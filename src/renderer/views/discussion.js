// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What members say about a video, wherever it is shown: on a title's page, beside the player,
// and under a post on the Social page. Two things are discussed:
//
//   a title    a film or series: members review it (stars, and words if they have them)
//   a copy     one torrent of it, once a member has posted it: likes, views and comments
//
// The pieces (stars, a like button, a report menu, a comment thread) are exported for the
// Social page, which draws its posts with the same ones.

import { h, replace, clear } from '../lib/dom.js';
import { plural } from '../../shared/format.js';
import { parseRelease, titleKey } from '../../shared/release.js';

/** Why a member reports something; the service knows the same words. */
export const REASONS = [
  ['spam', 'Spam or advertising'],
  ['wrong', 'Not what it says it is'],
  ['harmful', 'Harmful or illegal'],
  ['abuse', 'Abuse or harassment'],
  ['other', 'Something else'],
];

/** How long ago, in a word. */
export function ago(ms, now = Date.now()) {
  const secs = Math.max(0, Math.round((now - ms) / 1000));
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h`;
  if (secs < 30 * 86400) return `${Math.floor(secs / 86400)} d`;
  return new Date(ms).toLocaleDateString();
}

/** The title a release name is a copy of, as the service keys it; null when it has none. */
export function titleOf(name) {
  const parsed = parseRelease(String(name ?? ''));
  const title = parsed?.title || '';
  const key = titleKey(title);
  return key ? { key: key.slice(0, 80), name: title } : null;
}

/** The same for a title's own name (a title page knows it; nothing to parse). */
export function titleNamed(name) {
  const key = titleKey(String(name ?? ''));
  return key ? { key: key.slice(0, 80), name: String(name) } : null;
}

/** Five stars to pick from; `value` is the member's own (0 for none). */
export function starPicker(value, onPick, label = 'Your rating') {
  return h(
    'span.stars',
    { role: 'group', 'aria-label': label },
    [1, 2, 3, 4, 5].map((n) => h('button.star', { type: 'button', class: n <= value ? 'on' : '', 'aria-label': plural(n, 'star'), 'aria-pressed': n === value ? 'true' : 'false', onclick: () => onPick(n) }, '★')),
  );
}

/** A like button with its count; `onToggle(on)` answers `{ liked, likes }`. */
export function likeButton(state, onToggle, onError, label = 'Like') {
  const btn = h('button.chip.like', { type: 'button' });
  const draw = () => {
    btn.classList.toggle('on', state.liked);
    btn.setAttribute('aria-pressed', state.liked ? 'true' : 'false');
    btn.title = state.liked ? `Take your ${label.toLowerCase()} back` : label;
    replace(btn, h('span', { 'aria-hidden': 'true' }, '▲'), ` ${state.likes}`, h('span.sr-only', null, label === 'Like' ? ` ${state.likes === 1 ? 'like' : 'likes'}` : ` found this ${label.toLowerCase()}`));
  };
  btn.onclick = async () => {
    try {
      Object.assign(state, await onToggle(!state.liked));
      draw();
    } catch (err) {
      onError(err);
    }
  };
  draw();
  return btn;
}

/** "Report…" with the reasons to choose from. Nothing is removed by a report: a moderator looks. */
export function reportMenu(onReport, onError) {
  const select = h('select.report-menu', { 'aria-label': 'Report this to the moderators' }, h('option', { value: '' }, 'Report…'), REASONS.map(([value, label]) => h('option', { value }, label)));
  select.onchange = async () => {
    const reason = select.value;
    select.value = '';
    if (!reason) return;
    try {
      await onReport(reason);
    } catch (err) {
      onError(err);
    }
  };
  return select;
}

/**
 * The comments of a post, with the box to add one. Draws into `el`.
 * @param {HTMLElement} el
 * @param {object} o
 * @param {(action: string, args?: object) => Promise<any>} o.call
 * @param {string} o.postId
 * @param {boolean} o.moderator
 * @param {(address: string, name: string) => Node} o.member a member's name, as a link
 * @param {(count: number) => void} [o.onCount]
 */
export async function commentThread(el, { call, postId, moderator, member, onError, onNotice, onCount = () => {} }) {
  const draw = (comments) => {
    onCount(comments.length);
    const input = h('input', { type: 'text', placeholder: 'Add a comment', maxlength: '500', 'aria-label': 'Comment' });
    replace(
      el,
      comments.length === 0
        ? h('p.hint', null, 'No comments yet.')
        : h(
            'ul.comments',
            null,
            comments.map((c) =>
              h(
                'li',
                null,
                h('p.comment-by', null, member(c.author, c.authorName), h('span.comment-age', null, ` · ${ago(c.createdAt)}`)),
                h('p.comment-text', null, c.text),
                h(
                  'div.comment-actions',
                  null,
                  likeButton({ liked: c.liked, likes: c.likes }, (on) => call('like', { kind: 'comment', id: c.id, on }), onError),
                  c.mine || moderator
                    ? h(
                        'button.chip',
                        {
                          type: 'button',
                          onclick: async () => {
                            try {
                              await call('removeComment', { id: c.id });
                              draw(comments.filter((x) => x.id !== c.id));
                            } catch (err) {
                              onError(err);
                            }
                          },
                        },
                        'Remove',
                      )
                    : null,
                  c.mine
                    ? null
                    : reportMenu(async (reason) => {
                        await call('report', { kind: 'comment', id: c.id, reason });
                        onNotice('Reported to the moderators. Thank you.');
                      }, onError),
                ),
              ),
            ),
          ),
      h(
        'form.inline-form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (!input.value.trim()) return;
            try {
              draw((await call('comment', { id: postId, text: input.value })).comments);
            } catch (err) {
              onError(err);
            }
          },
        },
        input,
        h('button.btn.secondary.small', { type: 'submit' }, 'Comment'),
      ),
    );
  };
  replace(el, h('p.hint', null, 'Loading…'));
  try {
    draw((await call('getPost', { id: postId })).comments);
  } catch (err) {
    replace(el, h('p.hint', null, h('span.error', { role: 'alert' }, err.message)));
  }
}

/**
 * Members' reviews of a title, with the member's own to write. Draws into `el`.
 * @param {HTMLElement} el
 * @param {object} o
 * @param {{key: string, name: string}} o.title
 */
export async function reviewSection(el, { call, title, moderator, member, onError, onNotice }) {
  const draw = (view) => {
    const mine = view.mine;
    let stars = mine?.stars ?? 0;
    const words = h('textarea', { placeholder: `What did you think of ${title.name}? (optional)`, maxlength: '2000', rows: '3', 'aria-label': 'Your review' }, mine?.text ?? '');
    const picker = h('span');
    const pick = (n) => {
      stars = n;
      replace(picker, starPicker(stars, pick, 'Your stars'));
    };
    pick(stars);
    const status = h('span.hint', { 'aria-live': 'polite' });
    const average = view.title.ratings > 0 ? view.title.stars / view.title.ratings : null;
    replace(
      el,
      h('p.review-average', null, average === null ? 'No member has rated this yet.' : [h('span.review-score', null, `★ ${average.toFixed(1)}`), ` from ${plural(view.title.ratings, 'member')}`]),
      h(
        'form.review-form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (!stars) return replace(status, 'Pick your stars first.');
            try {
              draw(await call('review', { key: title.key, name: title.name, stars, text: words.value }));
              onNotice(mine ? 'Review changed.' : 'Review posted.');
            } catch (err) {
              onError(err);
            }
          },
        },
        h('div.review-form-head', null, h('span.review-yours', null, mine ? 'Your review' : 'Rate it, review it'), picker),
        words,
        h(
          'div.review-form-actions',
          null,
          h('button.btn.primary.small', { type: 'submit' }, mine ? 'Save' : 'Post review'),
          mine
            ? h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  onclick: async () => {
                    try {
                      await call('removeReview', { id: mine.id });
                      draw(await call('title', { key: title.key }));
                    } catch (err) {
                      onError(err);
                    }
                  },
                },
                'Remove',
              )
            : null,
          status,
        ),
      ),
      view.reviews.length === 0
        ? null
        : h(
            'ul.reviews',
            null,
            view.reviews.map((r) =>
              h(
                'li.review',
                null,
                h('p.comment-by', null, h('span.review-stars', { 'aria-label': plural(r.stars, 'star') }, '★'.repeat(r.stars)), ' ', member(r.author, r.authorName), h('span.comment-age', null, ` · ${ago(r.createdAt)}`)),
                h('p.comment-text', null, r.text),
                h(
                  'div.comment-actions',
                  null,
                  likeButton({ liked: r.liked, likes: r.likes }, (on) => call('like', { kind: 'review', id: r.id, on }), onError, 'Helpful'),
                  !r.mine && moderator
                    ? h(
                        'button.chip',
                        {
                          type: 'button',
                          onclick: async () => {
                            try {
                              await call('removeReview', { id: r.id });
                              draw(await call('title', { key: title.key }));
                            } catch (err) {
                              onError(err);
                            }
                          },
                        },
                        'Remove',
                      )
                    : null,
                  r.mine
                    ? null
                    : reportMenu(async (reason) => {
                        await call('report', { kind: 'review', id: r.id, reason });
                        onNotice('Reported to the moderators. Thank you.');
                      }, onError),
                ),
              ),
            ),
          ),
    );
  };
  replace(el, h('p.hint', null, 'Loading…'));
  try {
    draw(await call('title', { key: title.key }));
  } catch (err) {
    replace(el, h('p.hint', null, h('span.error', { role: 'alert' }, err.message)));
  }
}

/** The discussion of what is on screen: a title's reviews, and the comments on a copy of it. */
export class Discussion {
  /**
   * @param {HTMLElement} root
   * @param {object} o
   * @param {object} o.api the bridge (`api.social(action, args)`)
   * @param {() => void} o.onJoin someone without an account wants one
   * @param {(address: string) => void} o.onMember a member's name was chosen
   */
  constructor(root, { api, onError, onNotice, onJoin, onMember }) {
    this.root = root;
    this.api = api;
    this.onError = onError;
    this.onNotice = onNotice;
    this.onJoin = onJoin;
    this.onMember = onMember;
    this.gen = 0;
    this.shown = '';
  }

  clear() {
    this.gen++;
    this.shown = '';
    clear(this.root);
  }

  /**
   * Shows the discussion of a title and, where there is one, a copy of it.
   * @param {object} what
   * @param {{key: string, name: string}|null} [what.title]
   * @param {{infoHash: string, magnet?: string, name?: string}|null} [what.copy]
   * @param {boolean} [what.headings] false where the page has its own heading
   */
  async show({ title = null, copy = null, headings = true }) {
    const signature = `${title?.key ?? ''}|${copy?.infoHash ?? ''}`;
    if (signature === this.shown) return;
    const gen = ++this.gen;
    this.shown = signature;
    const call = (action, args) => this.api.social(action, args);
    const status = await call('status').catch(() => null);
    if (gen !== this.gen) return;
    if (!status?.available || (!title && !copy)) return clear(this.root);
    if (!status.account) {
      return replace(this.root, h('p.discussion-gate', null, 'Members of Torflix Social review what they watch and comment on it. ', h('button.btn.secondary.small', { type: 'button', onclick: this.onJoin }, 'Join')));
    }
    const moderator = status.account.role !== 'member';
    const member = (address, name) => h('button.member', { type: 'button', title: address, onclick: () => this.onMember(address) }, name);
    const shared = { call, moderator, member, onError: this.onError, onNotice: this.onNotice };
    const reviews = h('div.discussion-part');
    const comments = h('div.discussion-part');
    replace(this.root, title ? [headings ? h('h3.discussion-heading', null, `Reviews of ${title.name}`) : null, reviews] : null, copy ? [headings ? h('h3.discussion-heading', null, 'This copy') : null, comments] : null);
    if (title) reviewSection(reviews, { ...shared, title });
    if (copy) this.#copy(comments, copy, shared, gen);
  }

  async #copy(el, copy, shared, gen) {
    const { call, member } = shared;
    let found;
    try {
      found = await call('torrent', { infoHash: copy.infoHash });
    } catch (err) {
      return replace(el, h('p.hint', null, h('span.error', { role: 'alert' }, err.message)));
    }
    if (gen !== this.gen) return;
    const post = found.post;
    if (!post) {
      if (!copy.magnet) return replace(el, h('p.hint', null, 'No member has posted this copy, so it has no comments yet.'));
      return replace(
        el,
        h(
          'p.hint',
          null,
          'No member has posted this copy yet. Post it, and members can like it and comment on it. ',
          h(
            'button.btn.secondary.small',
            {
              type: 'button',
              onclick: async () => {
                try {
                  await call('post', { magnet: copy.magnet, title: copy.name || 'Untitled' });
                  this.onNotice('Posted to Torflix Social.');
                  this.#copy(el, copy, shared, gen);
                } catch (err) {
                  this.onError(err);
                }
              },
            },
            'Post this copy',
          ),
        ),
      );
    }
    const thread = h('div.thread');
    const count = h('span');
    replace(
      el,
      h('p.post-meta', null, 'Posted by ', member(post.author, post.authorName), ` · ${ago(post.createdAt)} · ${plural(post.plays, 'view')} · `, count),
      h(
        'div.post-actions',
        null,
        likeButton({ liked: post.liked, likes: post.likes }, (on) => call('like', { kind: 'post', id: post.id, on }), this.onError),
        post.mine
          ? null
          : reportMenu(async (reason) => {
              await call('report', { kind: 'post', id: post.id, reason });
              this.onNotice('Reported to the moderators. Thank you.');
            }, this.onError),
      ),
      thread,
    );
    commentThread(thread, { ...shared, postId: post.id, onCount: (n) => replace(count, plural(n, 'comment')) });
  }
}
