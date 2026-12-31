// SPDX-License-Identifier: MIT OR Apache-2.0
import { clear, h, replace } from './dom.js';

const DEFAULT_WIDTH = 1280;
const LARGE_WIDTH = 1920;
const bannerSize = (width) => width <= 480 ? 'small' : width <= DEFAULT_WIDTH ? 'medium' : width <= LARGE_WIDTH ? 'large' : 'original';

/** The artwork provider's sizes are capped at the original image's resolution. */
function backdropUrl(imdbId, width) {
  if (typeof imdbId !== 'string' || !/^tt\d{7,12}$/.test(imdbId)) return null;
  return 'https://images.metahub.space/background/' + bannerSize(width) + '/' + imdbId + '/img';
}

/** Decorative banner artwork, sized in device pixels even when the window moves between displays. */
export class BannerArt {
  constructor(className, fetchArtwork = () => true) {
    this.element = h('div.banner-art.' + className, { 'aria-hidden': 'true' });
    this.fetchArtwork = fetchArtwork;
    this.failed = new Set();
    this.pixels = typeof ResizeObserver === 'function' ? 0 : DEFAULT_WIDTH;
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(([entry]) => {
        const box = entry.devicePixelContentBoxSize?.[0];
        const scale = globalThis.devicePixelRatio ?? 1;
        const width = box?.inlineSize ?? entry.contentRect.width * scale;
        const height = box?.blockSize ?? entry.contentRect.height * scale;
        // A narrow, tall banner can crop a landscape image at the sides.
        this.pixels = width && Math.max(width, height * 16 / 9);
        this.refresh();
      });
      const physical = typeof ResizeObserverEntry !== 'undefined' && 'devicePixelContentBoxSize' in ResizeObserverEntry.prototype;
      observer.observe(this.element, physical ? { box: 'device-pixel-content-box' } : undefined);
    }
  }

  set(info) {
    const imdbId = info?.imdbId ?? info?.ids?.imdb;
    const poster = info?.image ?? info?.poster;
    const key = JSON.stringify([info?.backdrop, info?.backdropHD, poster, imdbId]);
    if (this.key !== key) {
      this.failed.clear();
      this.key = key;
    }
    this.info = info;
    this.refresh();
  }

  retry() {
    this.failed.clear();
    this.refresh();
  }

  refresh() {
    if (!this.pixels) return clear(this.element);
    const info = this.info;
    // On memory-constrained devices avoid decoding a full 4K/8K background.
    const limited = globalThis.navigator?.deviceMemory <= 2;
    const backdrop = limited && info?.backdropWidth > LARGE_WIDTH ? null : info?.backdrop;
    const poster = info?.image ?? info?.poster;
    const width = info?.backdropWidth ?? 0;
    const imdbId = this.fetchArtwork() ? info?.imdbId ?? info?.ids?.imdb : null;
    const responsive = backdropUrl(imdbId, limited ? Math.min(this.pixels, LARGE_WIDTH) : this.pixels);
    const smaller = this.pixels > LARGE_WIDTH ? backdropUrl(imdbId, LARGE_WIDTH) : null;
    // Use the provider's own wide image when it fits well, or when it supplies a 4K original.
    const preferBackdrop = (width >= this.pixels && width <= this.pixels * 1.5) || (width >= 3840 && this.pixels > LARGE_WIDTH);
    const urls = preferBackdrop ? [backdrop, responsive, smaller, info?.backdropHD, poster] : [responsive, backdrop, smaller, info?.backdropHD, poster];
    const url = urls.find((candidate) => candidate && !this.failed.has(candidate));
    this.element.classList.toggle('poster-only', Boolean(url && url === poster && url !== backdrop));
    if (!url) return clear(this.element);
    if (this.element.firstChild?.getAttribute('src') === url) return;
    const image = h('img', { alt: '', decoding: 'async', referrerpolicy: 'no-referrer',
      onerror: () => {
        if (this.element.firstChild !== image) return;
        this.failed.add(url);
        this.refresh();
      },
    });
    replace(this.element, image);
    image.setAttribute('src', url);
  }
}
