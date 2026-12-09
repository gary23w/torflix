// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Torflix's audio converter for the web app, compiled to WebAssembly (tools/web/build-audio.sh)
// and run in a worker (src/web/audio-worker.js). A browser decodes no Dolby Digital, Dolby
// Digital Plus, TrueHD or DTS sound; on a computer Torflix asks FFmpeg, a separate program, to
// turn such a track into AAC while the video plays. A page can run no program, so this is the
// same job done with FFmpeg's libraries inside the page:
//
//   tf_open()               opens the video file, read through the worker (Module.tfRead)
//   tf_probe()              its audio tracks, as the JSON ffprobe would print
//   tf_convert(track, at)   decodes one track from `at` seconds and writes it as AAC (stereo,
//                           ADTS) through the worker (Module.tfWrite), until the file ends or
//                           the worker says stop
//
// The video is not touched. Only decoders for those formats, an AAC encoder and the Matroska,
// MP4, MPEG-TS and AVI readers are built in, from FFmpeg's LGPL parts.

#include <emscripten.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>

// The worker's side: bytes of the file from a position (the count read, 0 at the end, below 0
// on failure), and converted bytes out (0, or below 0 to stop).
EM_JS(int, js_read, (double pos, uint8_t *buf, int len), { return Module.tfRead(pos, buf, len); });
EM_JS(int, js_write, (const uint8_t *buf, int len), { return Module.tfWrite(buf, len); });

#define IO_BUFFER (256 * 1024)
#define OUT_BUFFER (16 * 1024)
#define OUT_BITRATE 192000
/** A gap before the track's first sound is filled with silence up to this long. */
#define MAX_LEAD_SILENCE_SECS 10.0

static AVFormatContext *in = NULL;
static int64_t in_pos = 0;
static int64_t in_size = 0;
static int stopped = 0;

static int read_cb(void *opaque, uint8_t *buf, int size) {
  if (in_pos >= in_size) return AVERROR_EOF;
  if (size > in_size - in_pos) size = (int)(in_size - in_pos);
  int n = js_read((double)in_pos, buf, size);
  if (n < 0) return AVERROR(EIO);
  if (n == 0) return AVERROR_EOF;
  in_pos += n;
  return n;
}

static int64_t seek_cb(void *opaque, int64_t offset, int whence) {
  if (whence & AVSEEK_SIZE) return in_size;
  whence &= ~AVSEEK_FORCE;
  int64_t to = whence == SEEK_SET ? offset : whence == SEEK_CUR ? in_pos + offset : whence == SEEK_END ? in_size + offset : -1;
  if (to < 0) return AVERROR(EINVAL);
  in_pos = to;
  return in_pos;
}

static int write_cb(void *opaque, uint8_t *buf, int size) {
  if (js_write(buf, size) < 0) {
    stopped = 1;
    return AVERROR(EPIPE);
  }
  return size;
}

/** Opens the file of `size` bytes. 0, or an FFmpeg error. */
EMSCRIPTEN_KEEPALIVE
int tf_open(double size) {
  av_log_set_level(AV_LOG_ERROR);
  in_size = (int64_t)size;
  in_pos = 0;
  uint8_t *buffer = av_malloc(IO_BUFFER);
  AVIOContext *io = avio_alloc_context(buffer, IO_BUFFER, 0, NULL, read_cb, NULL, seek_cb);
  in = avformat_alloc_context();
  if (!buffer || !io || !in) return AVERROR(ENOMEM);
  in->pb = io;
  in->flags |= AVFMT_FLAG_CUSTOM_IO;
  // As ffprobe is asked on a computer: enough to know the audio tracks, not the whole file.
  in->probesize = 2000000;
  in->max_analyze_duration = 1000000;
  int err = avformat_open_input(&in, NULL, NULL, NULL);
  if (err < 0) return err;
  err = avformat_find_stream_info(in, NULL);
  return err < 0 ? err : 0;
}

static char probe_json[16384];

/** Appends a JSON string (quoted, escaped) to `out`; returns the new length. */
static size_t json_string(char *out, size_t at, size_t max, const char *text) {
  if (at + 1 < max) out[at++] = '"';
  for (const unsigned char *p = (const unsigned char *)text; *p && at + 8 < max; p++) {
    if (*p == '"' || *p == '\\') {
      out[at++] = '\\';
      out[at++] = (char)*p;
    } else if (*p < 0x20) {
      at += (size_t)snprintf(out + at, max - at, "\\u%04x", *p);
    } else {
      out[at++] = (char)*p;
    }
  }
  if (at + 1 < max) out[at++] = '"';
  out[at] = 0;
  return at;
}

/** The audio tracks in ffprobe's JSON shape: `{ "streams": [{ codec_name, channels, tags, disposition }] }`. */
EMSCRIPTEN_KEEPALIVE
const char *tf_probe(void) {
  size_t max = sizeof(probe_json);
  size_t at = (size_t)snprintf(probe_json, max, "{\"streams\":[");
  int first = 1;
  for (unsigned i = 0; in && i < in->nb_streams && at + 1024 < max; i++) {
    AVStream *st = in->streams[i];
    if (st->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
    const AVDictionaryEntry *lang = av_dict_get(st->metadata, "language", NULL, 0);
    const AVDictionaryEntry *title = av_dict_get(st->metadata, "title", NULL, 0);
    at += (size_t)snprintf(probe_json + at, max - at, "%s{\"index\":%u,\"codec_name\":", first ? "" : ",", i);
    at = json_string(probe_json, at, max, avcodec_get_name(st->codecpar->codec_id));
    at += (size_t)snprintf(probe_json + at, max - at, ",\"channels\":%d,\"tags\":{", st->codecpar->ch_layout.nb_channels);
    if (lang) {
      at += (size_t)snprintf(probe_json + at, max - at, "\"language\":");
      at = json_string(probe_json, at, max, lang->value);
    }
    if (title && strlen(title->value) < 200) {
      at += (size_t)snprintf(probe_json + at, max - at, "%s\"title\":", lang ? "," : "");
      at = json_string(probe_json, at, max, title->value);
    }
    at += (size_t)snprintf(probe_json + at, max - at, "},\"disposition\":{\"default\":%d}}", (st->disposition & AV_DISPOSITION_DEFAULT) ? 1 : 0);
    first = 0;
  }
  snprintf(probe_json + at, max - at, "]}");
  return probe_json;
}

/** Encodes what is in the queue, a full frame at a time (`flush`: the rest too, padded), and writes it. */
static int drain(AVAudioFifo *fifo, AVCodecContext *enc, AVFormatContext *out, AVFrame *frame, AVPacket *pkt, int64_t *pts, int flush) {
  for (;;) {
    int have = av_audio_fifo_size(fifo);
    if (have < enc->frame_size && !(flush && have > 0)) break;
    frame->nb_samples = enc->frame_size;
    frame->format = enc->sample_fmt;
    frame->sample_rate = enc->sample_rate;
    av_channel_layout_copy(&frame->ch_layout, &enc->ch_layout);
    int err = av_frame_get_buffer(frame, 0);
    if (err < 0) return err;
    int got = av_audio_fifo_read(fifo, (void **)frame->data, enc->frame_size);
    if (got < enc->frame_size) av_samples_set_silence(frame->data, got, enc->frame_size - got, 2, enc->sample_fmt);
    frame->pts = *pts;
    *pts += enc->frame_size;
    err = avcodec_send_frame(enc, frame);
    av_frame_unref(frame);
    if (err < 0) return err;
    while ((err = avcodec_receive_packet(enc, pkt)) >= 0) {
      pkt->stream_index = 0;
      err = av_write_frame(out, pkt);
      av_packet_unref(pkt);
      if (err < 0 || stopped) return stopped ? AVERROR(EPIPE) : err;
    }
    if (err != AVERROR(EAGAIN) && err != AVERROR_EOF) return err;
  }
  return 0;
}

/**
 * Converts audio track `track` (counted among the audio tracks) from `start` seconds. Returns 0
 * at the end of the file, 1 when the worker stopped it, or an FFmpeg error.
 */
EMSCRIPTEN_KEEPALIVE
int tf_convert(int track, double start) {
  if (!in) return AVERROR(EINVAL);
  int index = -1;
  for (unsigned i = 0, n = 0; i < in->nb_streams; i++) {
    AVStream *st = in->streams[i];
    if (st->codecpar->codec_type == AVMEDIA_TYPE_AUDIO && (int)n++ == track) index = (int)i;
    else st->discard = AVDISCARD_ALL;
  }
  if (index < 0) return AVERROR_STREAM_NOT_FOUND;
  AVStream *st = in->streams[index];

  const AVCodec *decoder = avcodec_find_decoder(st->codecpar->codec_id);
  if (!decoder) return AVERROR_DECODER_NOT_FOUND;
  AVCodecContext *dec = avcodec_alloc_context3(decoder);
  if (!dec) return AVERROR(ENOMEM);
  int err = avcodec_parameters_to_context(dec, st->codecpar);
  if (err < 0) return err;
  dec->pkt_timebase = st->time_base;
  if ((err = avcodec_open2(dec, decoder, NULL)) < 0) return err;

  // Positions count from the file's first timestamp, as the video element's do.
  double origin = in->start_time != AV_NOPTS_VALUE ? (double)in->start_time / AV_TIME_BASE : 0.0;
  double target = origin + (start > 0 ? start : 0);
  if (start > 0) {
    err = av_seek_frame(in, -1, (int64_t)(target * AV_TIME_BASE), AVSEEK_FLAG_BACKWARD);
    if (err < 0) return err;
  }

  AVPacket *pkt = av_packet_alloc();
  AVPacket *out_pkt = av_packet_alloc();
  AVFrame *frame = av_frame_alloc();
  AVFrame *out_frame = av_frame_alloc();
  AVCodecContext *enc = NULL;
  AVFormatContext *out = NULL;
  SwrContext *swr = NULL;
  AVAudioFifo *fifo = NULL;
  uint8_t **converted = NULL;
  int converted_size = 0;
  int64_t out_pts = 0;
  int64_t to_skip = -1; // samples before `target` still to drop; -1 until the first frame says
  int eof = 0;
  stopped = 0;
  err = 0;

  while (!stopped) {
    if (!eof) {
      int r = av_read_frame(in, pkt);
      if (r == AVERROR_EOF) {
        eof = 1;
        avcodec_send_packet(dec, NULL);
      } else if (r < 0) {
        err = r;
        break;
      } else {
        if (pkt->stream_index == index) avcodec_send_packet(dec, pkt);
        av_packet_unref(pkt);
      }
    }
    int r;
    while ((r = avcodec_receive_frame(dec, frame)) >= 0) {
      if (!enc) {
        // The first decoded frame says what the track really is: set the rest up from it.
        static const int rates[] = { 48000, 44100, 32000, 24000, 22050, 16000, 96000, 88200, 0 };
        int rate = 48000;
        for (int i = 0; rates[i]; i++) if (rates[i] == frame->sample_rate) rate = frame->sample_rate;
        const AVCodec *aac = avcodec_find_encoder(AV_CODEC_ID_AAC);
        enc = aac ? avcodec_alloc_context3(aac) : NULL;
        if (!enc) { err = AVERROR_ENCODER_NOT_FOUND; break; }
        enc->sample_fmt = AV_SAMPLE_FMT_FLTP;
        enc->sample_rate = rate;
        enc->bit_rate = OUT_BITRATE;
        enc->time_base = (AVRational){ 1, rate };
        av_channel_layout_default(&enc->ch_layout, 2);
        if ((err = avcodec_open2(enc, aac, NULL)) < 0) break;
        if ((err = swr_alloc_set_opts2(&swr, &enc->ch_layout, enc->sample_fmt, rate, &frame->ch_layout, frame->format, frame->sample_rate, 0, NULL)) < 0) break;
        if ((err = swr_init(swr)) < 0) break;
        fifo = av_audio_fifo_alloc(enc->sample_fmt, 2, enc->frame_size * 8);
        if (!fifo) { err = AVERROR(ENOMEM); break; }
        if ((err = avformat_alloc_output_context2(&out, NULL, "adts", NULL)) < 0) break;
        uint8_t *buffer = av_malloc(OUT_BUFFER);
        out->pb = avio_alloc_context(buffer, OUT_BUFFER, 1, NULL, NULL, write_cb, NULL);
        out->flags |= AVFMT_FLAG_CUSTOM_IO | AVFMT_FLAG_FLUSH_PACKETS;
        AVStream *os = avformat_new_stream(out, NULL);
        if (!out->pb || !os) { err = AVERROR(ENOMEM); break; }
        os->time_base = enc->time_base;
        if ((err = avcodec_parameters_from_context(os->codecpar, enc)) < 0) break;
        if ((err = avformat_write_header(out, NULL)) < 0) break;

        // Where this first frame is against where the stream must begin: drop what is before
        // it, or lead with silence when the sound starts later.
        int64_t ts = frame->best_effort_timestamp;
        double at = ts != AV_NOPTS_VALUE ? ts * av_q2d(st->time_base) : target;
        double early = target - at;
        to_skip = early > 0 ? (int64_t)(early * rate) : 0;
        if (early < 0) {
          double gap = -early < MAX_LEAD_SILENCE_SECS ? -early : MAX_LEAD_SILENCE_SECS;
          int silent = (int)(gap * rate);
          uint8_t **quiet = NULL;
          if (silent > 0 && av_samples_alloc_array_and_samples(&quiet, NULL, 2, silent, enc->sample_fmt, 0) >= 0) {
            av_samples_set_silence(quiet, 0, silent, 2, enc->sample_fmt);
            av_audio_fifo_write(fifo, (void **)quiet, silent);
            av_freep(&quiet[0]);
            av_freep(&quiet);
          }
        }
      }
      int max_out = swr_get_out_samples(swr, frame->nb_samples);
      if (max_out > converted_size) {
        if (converted) {
          av_freep(&converted[0]);
          av_freep(&converted);
        }
        if ((err = av_samples_alloc_array_and_samples(&converted, NULL, 2, max_out, enc->sample_fmt, 0)) < 0) break;
        converted_size = max_out;
      }
      int got = swr_convert(swr, converted, max_out, (const uint8_t **)frame->extended_data, frame->nb_samples);
      av_frame_unref(frame);
      if (got < 0) { err = got; break; }
      int from = 0;
      if (to_skip > 0) {
        from = to_skip < got ? (int)to_skip : got;
        to_skip -= from;
      }
      if (got > from) {
        uint8_t *planes[2] = { converted[0] + (size_t)from * sizeof(float), converted[1] + (size_t)from * sizeof(float) };
        av_audio_fifo_write(fifo, (void **)planes, got - from);
      }
      if ((err = drain(fifo, enc, out, out_frame, out_pkt, &out_pts, 0)) < 0) break;
    }
    if (err < 0) break;
    if (r == AVERROR_EOF) break;
    if (r != AVERROR(EAGAIN)) { err = r; break; }
  }

  if (enc && out && err >= 0 && !stopped) {
    // The end of the file: what is left in the queue and in the encoder.
    err = drain(fifo, enc, out, out_frame, out_pkt, &out_pts, 1);
    if (err >= 0) {
      avcodec_send_frame(enc, NULL);
      while (avcodec_receive_packet(enc, out_pkt) >= 0) {
        out_pkt->stream_index = 0;
        av_write_frame(out, out_pkt);
        av_packet_unref(out_pkt);
      }
      av_write_trailer(out);
      avio_flush(out->pb);
    }
  }
  // One conversion per worker: the worker ends with it, so nothing is freed piece by piece.
  if (stopped) return 1;
  return err < 0 ? err : 0;
}
