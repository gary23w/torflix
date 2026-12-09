// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Community page: what members posted, as feeds (For you, Following, Latest), the top
// hundred, and profiles. A member posts a torrent, and plays, rates, comments on, reposts
// and shares other members' posts. Someone without an account sees only how to make one:
// the community is for members, and nothing is asked of its service before that.

import { h, replace, clear } from '../lib/dom.js';
import { plural } from '../../shared/format.js';

const TABS = [
  { id: 'foryou', label: 'For you' },
  { id: 'following', label: 'Following' },
  { id: 'latest', label: 'Latest' },
  { id: 'top', label: 'Top 100' },
  { id: 'profile', label: 'Profile' },
];
const EMPTY = {
  foryou: 'Nothing posted yet. Be the first: post a torrent.',
  following: 'Posts and reposts of the members you follow appear here. Open a member’s name to follow them.',
  latest: 'Nothing posted yet.',
  top: 'The top 100 fills as members post: the newest hundred, until members take places in it.',
};

/** How long ago, in a word. */
export function ago(ms, now = Date.now()) {
  const secs = Math.max(0, Math.round((now - ms) / 1000));
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h`;
  if (secs < 30 * 86400) return `${Math.floor(secs / 86400)} d`;
  return new Date(ms).toLocaleDateString();
}

const short = (address) => `${address.slice(0, 4)}…${address.slice(-4)}`;

export class CommunityView {
  /**
   * @param {HTMLElement} root
   * @param {object} opts
   * @param {object} opts.api the bridge (`api.social(action, args)`)
   * @param {(post: object) => void} opts.onPlay
   * @param {(err: Error) => void} opts.onError
   * @param {(message: string) => void} opts.onNotice
   */
  constructor(root, { api, onPlay, onError, onNotice }) {
    this.root = root;
    this.api = api;
    this.onPlay = onPlay;
    this.onError = onError;
    this.onNotice = onNotice;
    this.status = null;
    this.tab = 'foryou';
    /** The profile shown on the Profile tab: an address, or null for the member's own. */
    this.profileOf = null;
    this.composing = false;
    this.body = h('div.community-body');
    this.head = h('div.community-head');
    replace(this.root, h('section.page.community', { 'aria-labelledby': 'community-heading' }, this.head, this.body));
  }

  call(action, args) {
    return this.api.social(action, args);
  }

  /** The page came on screen. */
  async show() {
    try {
      this.status = await this.call('status');
    } catch (err) {
      this.status = { available: false, account: null };
      this.onError(err);
    }
    this.renderHead();
    if (this.status.account) this.load();
    else this.renderGate();
  }

  renderHead() {
    const member = Boolean(this.status?.account);
    replace(
      this.head,
      h('h2#community-heading', { tabindex: '-1' }, 'Community'),
      member
        ? h(
            'div.community-tabs',
            { role: 'tablist' },
            TABS.map((t) =>
              h(
                'button.tab',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': this.tab === t.id ? 'true' : 'false',
                  class: this.tab === t.id ? 'active' : '',
                  onclick: () => {
                    this.tab = t.id;
                    if (t.id === 'profile') this.profileOf = null;
                    this.renderHead();
                    this.load();
                  },
                },
                t.label,
              ),
            ),
          )
        : null,
      member
        ? h(
            'button.btn.primary.small',
            {
              type: 'button',
              onclick: () => {
                this.composing = !this.composing;
                this.renderComposer();
              },
            },
            'Post a torrent',
          )
        : null,
    );
  }

  // ----- no account yet -----

  renderGate(error = null) {
    if (!this.status.available) {
      return replace(this.body, h('p.community-empty', null, 'The community is turned off. Settings has the switch.'));
    }
    const keyInput = h('input', { type: 'password', placeholder: 'Wallet key (base58)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Wallet key' });
    const begin = (action, args) => async () => {
      replace(note, 'Signing in…');
      try {
        this.status = await this.call(action, args?.());
        this.renderHead();
        this.load();
      } catch (err) {
        this.renderGate(err.message);
      }
    };
    const note = h('p.status-line', { 'aria-live': 'polite' }, error ? h('span.error', { role: 'alert' }, error) : '');
    replace(
      this.body,
      h(
        'div.community-gate',
        null,
        h('h3', null, 'Members post what they are watching'),
        h(
          'p',
          null,
          'An account is a Solana wallet: no e-mail address, no password. Torflix can make one on this device, and with it you can post torrents, rate, comment, repost and follow. The service sees your wallet address and what you do in the community; it is asked nothing until you make an account.',
        ),
        h(
          'div.gate-actions',
          null,
          h('button.btn.primary', { type: 'button', onclick: begin('create') }, 'Create an account'),
          this.status.walletAvailable ? h('button.btn.secondary', { type: 'button', onclick: begin('connectWallet') }, 'Use my browser wallet') : null,
        ),
        h(
          'details.gate-import',
          null,
          h('summary', null, 'I have a wallet key'),
          h('p.hint', null, 'Paste the key Torflix showed you on another device, or a wallet’s private key. It stays on this device.'),
          h(
            'form.open-form',
            {
              onsubmit: (e) => {
                e.preventDefault();
                begin('importKey', () => ({ key: keyInput.value }))();
              },
            },
            keyInput,
            h('button.btn.secondary', { type: 'submit' }, 'Use this key'),
          ),
        ),
        note,
      ),
    );
  }

  // ----- feeds -----

  async load() {
    if (!this.status?.account) return;
    const tab = this.tab;
    if (!this.body.querySelector('.post-list')) replace(this.body, h('p.community-empty', null, h('span.pulse'), ' Loading…'));
    try {
      if (tab === 'profile') {
        const address = this.profileOf ?? this.status.account.address;
        const view = await this.call('profile', { address });
        if (this.tab === tab) this.renderProfile(view);
        return;
      }
      const view = tab === 'top' ? await this.call('top') : await this.call('feed', { tab });
      if (this.tab === tab) this.renderFeed(view.posts, tab, view.unplayable ?? 0);
    } catch (err) {
      replace(this.body, h('p.community-empty', null, h('span.error', { role: 'alert' }, err.message), ' ', h('button.btn.secondary.small', { type: 'button', onclick: () => this.load() }, 'Try again')));
    }
  }

  renderFeed(posts, tab, unplayable = 0) {
    this.composerEl = h('div.composer-slot');
    replace(
      this.body,
      this.composerEl,
      tab === 'top' ? h('p.hint', null, 'The newest hundred posts, first in, first out. Paying for a place in this list comes next.') : null,
      posts.length === 0 ? h('p.community-empty', null, unplayable > 0 ? 'Nothing here can be played in a browser right now.' : EMPTY[tab]) : h('ol.post-list', { class: tab === 'top' ? 'ranked' : '' }, posts.map((p, i) => this.card(p, tab === 'top' ? i + 1 : null))),
      // In a browser, posts nobody reachable is sharing are left out (src/web/reach.js).
      unplayable > 0 ? h('p.hint', null, `${plural(unplayable, 'more post')} can be played with the Torflix app, which reaches the whole swarm.`) : null,
    );
    this.renderComposer();
  }

  renderComposer() {
    if (!this.composerEl) return;
    if (!this.composing) return clear(this.composerEl);
    const magnet = h('input', { type: 'text', placeholder: 'magnet:?xt=urn:btih:…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Magnet link', required: true });
    const title = h('input', { type: 'text', placeholder: 'Title, for example: Sintel (2010) 1080p', maxlength: '150', 'aria-label': 'Title', required: true });
    const note = h('textarea', { placeholder: 'Say something about it (optional)', maxlength: '500', rows: '2', 'aria-label': 'Note' });
    const status = h('p.status-line', { 'aria-live': 'polite' });
    // The link's own name, where it has one, is a start for the title.
    magnet.addEventListener('change', () => {
      const dn = /[?&]dn=([^&]+)/.exec(magnet.value)?.[1];
      if (dn && !title.value) {
        try {
          title.value = decodeURIComponent(dn.replace(/\+/g, ' ')).slice(0, 150);
        } catch {
          // a name that is not text
        }
      }
    });
    replace(
      this.composerEl,
      h(
        'form.composer',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            replace(status, 'Posting…');
            try {
              await this.call('post', { magnet: magnet.value.trim(), title: title.value, note: note.value });
              this.composing = false;
              this.tab = 'latest';
              this.renderHead();
              this.load();
            } catch (err) {
              replace(status, h('span.error', { role: 'alert' }, err.message));
            }
          },
        },
        magnet,
        title,
        note,
        h('div.composer-actions', null, h('button.btn.primary.small', { type: 'submit' }, 'Post'), h('span.hint', null, 'Members see the title, your name and the link. Post only what you may share.')),
        status,
      ),
    );
    magnet.focus();
  }

  /** One post as a list item; it redraws itself when the member acts on it. */
  card(post, rank = null) {
    const li = h('li.post', { dataset: { id: post.id } });
    const draw = (p) => {
      post = { ...p, repost: p.repost ?? post.repost };
      const average = post.ratings > 0 ? post.stars / post.ratings : null;
      const act = (fn) => async () => {
        try {
          await fn();
        } catch (err) {
          this.onError(err);
        }
      };
      const thread = h('div.thread');
      const stars = h(
        'span.stars',
        { role: 'group', 'aria-label': 'Your rating' },
        [1, 2, 3, 4, 5].map((n) =>
          h(
            'button.star',
            {
              type: 'button',
              class: n <= post.myRating ? 'on' : '',
              'aria-label': plural(n, 'star'),
              'aria-pressed': n === post.myRating ? 'true' : 'false',
              onclick: act(async () => draw((await this.call('rate', { id: post.id, stars: n })).post)),
            },
            '★',
          ),
        ),
      );
      replace(
        li,
        rank !== null ? h('span.post-rank', { 'aria-hidden': 'true' }, String(rank)) : null,
        h(
          'div.post-main',
          null,
          post.repost ? h('p.post-repost', null, '↻ ', this.memberLink(post.repost.by, post.repost.byName), ' reposted', post.repost.note ? `: ${post.repost.note}` : '') : null,
          h('h3.post-title', null, post.title),
          h(
            'p.post-meta',
            null,
            this.memberLink(post.author, post.authorName),
            ` · ${ago(post.createdAt)}`,
            average !== null ? ` · ★ ${average.toFixed(1)} (${post.ratings})` : '',
            ` · ${plural(post.plays, 'play')}`,
          ),
          post.note ? h('p.post-note', null, post.note) : null,
          h(
            'div.post-actions',
            null,
            // A member's own post stays listed in a browser even when nobody reachable shares it.
            h('button.btn.primary.small', { type: 'button', disabled: post.playable === false, title: post.playable === false ? 'Nobody a browser can reach is sharing this yet. The Torflix app can play it.' : null, onclick: () => this.onPlay(post) }, 'Play'),
            stars,
            h('button.btn.secondary.small', { type: 'button', onclick: act(() => this.toggleThread(post, thread, draw)) }, `Comments ${post.comments}`),
            h(
              'button.btn.secondary.small',
              {
                type: 'button',
                disabled: post.mine || post.reposted,
                title: post.mine ? 'Your own post' : post.reposted ? 'You reposted this' : 'Put it on your profile and in your followers’ feeds',
                onclick: act(async () => {
                  await this.call('repost', { id: post.id });
                  draw({ ...post, reposted: true, reposts: post.reposts + 1 });
                  this.onNotice('Reposted to your profile.');
                }),
              },
              `${post.reposted ? 'Reposted' : 'Repost'} ${post.reposts}`,
            ),
            h(
              'button.btn.secondary.small',
              {
                type: 'button',
                onclick: act(async () => {
                  await navigator.clipboard.writeText(post.magnet);
                  this.onNotice('Magnet link copied.');
                }),
              },
              'Share',
            ),
            post.mine || post.repost?.mine
              ? h(
                  'button.btn.secondary.small',
                  {
                    type: 'button',
                    onclick: act(async () => {
                      await this.call('remove', { id: post.repost?.mine ? post.repost.id : post.id });
                      li.remove();
                    }),
                  },
                  post.repost?.mine ? 'Undo repost' : 'Remove',
                )
              : h(
                  'button.btn.secondary.small',
                  {
                    type: 'button',
                    title: 'Tell the moderator this post should not be here',
                    onclick: act(async () => {
                      await this.call('report', { id: post.id });
                      this.onNotice('Reported. Thank you.');
                    }),
                  },
                  'Report',
                ),
          ),
          thread,
        ),
      );
    };
    draw(post);
    return li;
  }

  memberLink(address, name) {
    return h(
      'button.member',
      {
        type: 'button',
        title: address,
        onclick: () => {
          this.tab = 'profile';
          this.profileOf = address;
          this.renderHead();
          this.load();
        },
      },
      name,
    );
  }

  async toggleThread(post, el, redraw) {
    if (el.childElementCount > 0) return clear(el);
    const show = ({ comments }) => {
      const input = h('input', { type: 'text', placeholder: 'Add a comment', maxlength: '500', 'aria-label': 'Comment' });
      replace(
        el,
        comments.length === 0 ? h('p.hint', null, 'No comments yet.') : h('ul.comments', null, comments.map((c) => h('li', null, this.memberLink(c.author, c.authorName), h('span.comment-age', null, ` · ${ago(c.createdAt)}`), h('p', null, c.text)))),
        h(
          'form.open-form',
          {
            onsubmit: async (e) => {
              e.preventDefault();
              if (!input.value.trim()) return;
              try {
                const view = await this.call('comment', { id: post.id, text: input.value });
                // The card is drawn again with the new count; its thread is opened again.
                redraw(view.post);
                const again = this.root.querySelector(`.post[data-id="${post.id}"] .thread`);
                if (again) this.toggleThread(view.post, again, redraw);
              } catch (err) {
                this.onError(err);
              }
            },
          },
          input,
          h('button.btn.secondary.small', { type: 'submit' }, 'Comment'),
        ),
      );
    };
    show(await this.call('getPost', { id: post.id }));
  }

  // ----- profiles -----

  renderProfile({ user, following, mine, posts }) {
    this.composerEl = h('div.composer-slot');
    const act = (fn) => async () => {
      try {
        await fn();
      } catch (err) {
        this.onError(err);
      }
    };
    let tools = null;
    if (mine) {
      const name = h('input', { type: 'text', value: this.status.account.name && !this.status.account.name.includes('…') ? this.status.account.name : '', placeholder: 'Name (3 to 20 letters, digits, _)', maxlength: '20', 'aria-label': 'Name' });
      const bio = h('input', { type: 'text', value: user.bio, placeholder: 'A line about you', maxlength: '160', 'aria-label': 'About you' });
      tools = h(
        'div.profile-tools',
        null,
        h(
          'form.open-form',
          {
            onsubmit: (e) => {
              e.preventDefault();
              act(async () => {
                await this.call('setProfile', { name: name.value.trim(), bio: bio.value });
                this.status = await this.call('status');
                this.onNotice('Profile saved.');
                this.load();
              })();
            },
          },
          name,
          bio,
          h('button.btn.secondary.small', { type: 'submit' }, 'Save'),
        ),
        h(
          'div.gate-actions',
          null,
          this.status.account.wallet
            ? null
            : h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  title: 'The key is the account: whoever has it can sign in as you. Keep it somewhere safe.',
                  onclick: act(async () => {
                    await navigator.clipboard.writeText(await this.call('exportKey'));
                    this.onNotice('Wallet key copied. Whoever has it can sign in as you: keep it safe, and clear your clipboard.');
                  }),
                },
                'Copy my wallet key',
              ),
          h(
            'button.btn.secondary.small',
            {
              type: 'button',
              onclick: act(async () => {
                if (!this.status.account.wallet && !confirm('Remove the account from this device? Without a copy of its wallet key you cannot sign in to it again.')) return;
                this.status = await this.call('signOut', { forget: true });
                this.renderHead();
                this.renderGate();
              }),
            },
            'Remove account from this device',
          ),
        ),
      );
    }
    replace(
      this.body,
      this.composerEl,
      h(
        'div.profile',
        null,
        h('h3', null, user.name),
        h('p.post-meta', { title: user.address }, `${short(user.address)} · ${plural(user.posts, 'post')} · ${plural(user.followers, 'follower')} · following ${user.following}`),
        user.bio ? h('p.post-note', null, user.bio) : null,
        mine
          ? tools
          : h(
              'button.btn.small',
              {
                type: 'button',
                class: following ? 'secondary' : 'primary',
                onclick: act(async () => {
                  await this.call('follow', { address: user.address, on: !following });
                  this.load();
                }),
              },
              following ? 'Following' : 'Follow',
            ),
      ),
      posts.length === 0 ? h('p.community-empty', null, mine ? 'Your posts and reposts appear here.' : 'Nothing posted yet.') : h('ol.post-list', null, posts.map((p) => this.card(p))),
    );
    this.renderComposer();
  }
}
