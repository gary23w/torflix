// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Social page: what members posted, as feeds (For you, Following, Latest), the top
// hundred, and profiles. A member posts a torrent, and plays, likes, rates, comments on,
// reposts and shares other members' posts. Someone without an account sees only how to make
// one: the community is for members, and nothing is asked of its service before that.
//
// Moderators have one more tab: what members reported, to keep or remove. A report removes
// nothing by itself.

import { h, replace, clear } from '../lib/dom.js';
import { plural } from '../../shared/format.js';
import { REASONS, ago, commentThread, likeButton, reportMenu, starPicker } from './discussion.js';

export { ago };

const TABS = [
  { id: 'foryou', label: 'For you' },
  { id: 'following', label: 'Following' },
  { id: 'latest', label: 'Latest' },
  { id: 'top', label: 'Top 100' },
  { id: 'profile', label: 'Profile' },
];
const MODERATION = { id: 'moderation', label: 'Moderation' };
const EMPTY = {
  foryou: 'No posts yet.',
  following: 'Posts and reposts of the members you follow appear here. Choose a member’s name to see their profile and follow them.',
  latest: 'No posts yet.',
  top: 'No posts yet.',
};
const REASON_LABEL = Object.fromEntries(REASONS);
const ROLE_LABEL = { owner: 'Owner', moderator: 'Moderator' };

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
    this.head = h('div.community-head');
    this.tabsEl = h('div.community-tabs');
    this.composerEl = h('div.composer-slot');
    this.body = h('div.community-body');
    replace(this.root, h('section.page.community', { 'aria-labelledby': 'community-heading' }, this.head, this.tabsEl, this.composerEl, this.body));
  }

  call(action, args) {
    return this.api.social(action, args);
  }

  get moderator() {
    return (this.status?.account?.role ?? 'member') !== 'member';
  }

  /** Runs something a button asked for; what goes wrong is said, not thrown. */
  act(fn) {
    return async (...args) => {
      try {
        await fn(...args);
      } catch (err) {
        this.onError(err);
      }
    };
  }

  /** The page came on screen. */
  async show() {
    try {
      this.status = await this.call('status');
      // Whether this member moderates can change while the app is open.
      if (this.status.account) {
        await this.call('me').catch(() => {});
        this.status = await this.call('status');
      }
    } catch (err) {
      this.status = { available: false, account: null };
      this.onError(err);
    }
    if (this.tab === 'moderation' && !this.moderator) this.tab = 'foryou';
    this.renderHead();
    if (this.status.account) this.load();
    else this.renderGate();
  }

  /** Opens a member's profile (from a name anywhere in the app). */
  openProfile(address) {
    this.tab = 'profile';
    this.profileOf = address;
    this.renderHead();
    this.load();
  }

  go(tab) {
    this.tab = tab;
    if (tab === 'profile') this.profileOf = null;
    this.renderHead();
    this.load();
  }

  renderHead() {
    const member = Boolean(this.status?.account);
    replace(
      this.head,
      h('h2#community-heading', { tabindex: '-1' }, 'Social'),
      member
        ? h(
            'button.btn.primary',
            {
              type: 'button',
              'aria-expanded': this.composing ? 'true' : 'false',
              onclick: () => {
                this.composing = !this.composing;
                this.renderComposer();
              },
            },
            'Post a torrent',
          )
        : null,
    );
    const tabs = this.moderator ? [...TABS, MODERATION] : TABS;
    replace(
      this.tabsEl,
      member
        ? h(
            'div.segmented',
            { role: 'tablist', 'aria-label': 'Social' },
            tabs.map((t) => h('button', { type: 'button', role: 'tab', 'aria-selected': this.tab === t.id ? 'true' : 'false', class: this.tab === t.id ? 'on' : '', dataset: { tab: t.id }, onclick: () => this.go(t.id) }, t.label)),
          )
        : null,
    );
    this.renderComposer();
  }

  // ----- no account yet -----

  renderGate(error = null) {
    clear(this.composerEl);
    if (!this.status.available) {
      return replace(this.body, h('p.community-empty', null, 'Torflix Social is turned off. Settings has the switch.'));
    }
    const keyInput = h('input', { type: 'password', placeholder: 'Wallet key (base58)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Wallet key' });
    const begin = (action, args) => async () => {
      replace(note, 'Signing in…');
      try {
        this.status = await this.call(action, args?.());
        this.show();
      } catch (err) {
        this.renderGate(err.message);
      }
    };
    const note = h('p.status-line', { 'aria-live': 'polite' }, error ? h('span.error', { role: 'alert' }, error) : '');
    replace(
      this.body,
      h(
        'div.community-card.community-gate',
        null,
        h('h3', null, 'Members post what they are watching'),
        h(
          'p',
          null,
          'An account is a Solana wallet: no e-mail address, no password. Torflix can make one on this device, and with it you can post torrents, like, rate, review, comment, repost and follow. The service sees your wallet address and what you do here; it is asked nothing until you make an account.',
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
            'form.inline-form',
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
      if (tab === 'moderation') {
        const [queue, mods, log] = await Promise.all([this.call('modQueue'), this.call('moderators'), this.call('modLog')]);
        if (this.tab === tab) this.renderModeration(queue.items, mods.members, log.entries);
        return;
      }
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
    replace(
      this.body,
      tab === 'top' ? h('p.hint.community-note', null, 'A hundred places. Posts the moderators feature lead; the rest are the newest, first in, first out. Posting is free.') : null,
      posts.length === 0 ? h('p.community-empty', null, unplayable > 0 ? 'Nothing here can be played in a browser right now.' : EMPTY[tab]) : h('ol.post-list', { class: tab === 'top' ? 'ranked' : '' }, posts.map((p, i) => this.card(p, tab === 'top' ? i + 1 : null))),
      // In a browser, posts nobody reachable is sharing are left out (src/web/reach.js).
      unplayable > 0 ? h('p.hint.community-note', null, `${plural(unplayable, 'more post')} can be played with the Torflix app, which reaches the whole swarm.`) : null,
    );
  }

  renderComposer() {
    if (!this.composing || !this.status?.account) return clear(this.composerEl);
    const magnet = h('input', { type: 'text', placeholder: 'magnet:?xt=urn:btih:…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Magnet link', required: true });
    const title = h('input', { type: 'text', placeholder: 'Title, for example: Sintel (2010) 1080p', maxlength: '150', 'aria-label': 'Title', required: true });
    const note = h('textarea', { placeholder: 'Say something about it (optional)', maxlength: '500', rows: '2', 'aria-label': 'Note' });
    const status = h('span.hint', { 'aria-live': 'polite' }, 'Members see the title, your name and the link. Post only what you may share.');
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
        'form.community-card.composer',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            replace(status, 'Posting…');
            try {
              await this.call('post', { magnet: magnet.value.trim(), title: title.value, note: note.value });
              this.composing = false;
              this.go('latest');
            } catch (err) {
              replace(status, h('span.error', { role: 'alert' }, err.message));
            }
          },
        },
        magnet,
        title,
        note,
        h(
          'div.composer-actions',
          null,
          h('button.btn.primary.small', { type: 'submit' }, 'Post'),
          h(
            'button.btn.secondary.small',
            {
              type: 'button',
              onclick: () => {
                this.composing = false;
                this.renderHead();
              },
            },
            'Cancel',
          ),
          status,
        ),
      ),
    );
    magnet.focus();
  }

  /** One post as a list item; it redraws itself when the member acts on it. */
  card(post, rank = null) {
    const li = h('li.community-card.post', { dataset: { id: post.id } });
    const draw = (p) => {
      post = { ...p, repost: p.repost ?? post.repost, playable: p.playable ?? post.playable };
      const average = post.ratings > 0 ? post.stars / post.ratings : null;
      const thread = h('div.thread');
      const comments = h('button.chip', { type: 'button', 'aria-expanded': 'false' }, `Comments ${post.comments}`);
      comments.onclick = () => {
        if (thread.childElementCount > 0) {
          comments.setAttribute('aria-expanded', 'false');
          return clear(thread);
        }
        comments.setAttribute('aria-expanded', 'true');
        commentThread(thread, {
          call: (a, b) => this.call(a, b),
          postId: post.id,
          moderator: this.moderator,
          member: (a, n) => this.memberLink(a, n),
          onError: this.onError,
          onNotice: this.onNotice,
          onCount: (n) => {
            post.comments = n;
            comments.textContent = `Comments ${n}`;
          },
        });
      };
      const mineToRemove = post.mine || post.repost?.mine;
      replace(
        li,
        rank !== null ? h('span.post-rank', { 'aria-hidden': 'true' }, String(rank)) : null,
        h(
          'div.post-main',
          null,
          post.repost ? h('p.post-repost', null, '↻ ', this.memberLink(post.repost.by, post.repost.byName), ' reposted', post.repost.note ? `: ${post.repost.note}` : '') : null,
          h('h3.post-title', null, post.title, post.featured ? h('span.chip.on.post-badge', null, 'Featured') : null),
          h('p.post-meta', null, this.memberLink(post.author, post.authorName), ` · ${ago(post.createdAt)}`, ` · ${plural(post.plays, 'view')}`, average !== null ? ` · ★ ${average.toFixed(1)} (${post.ratings})` : ''),
          post.note ? h('p.post-note', null, post.note) : null,
          h(
            'div.post-actions',
            null,
            // A member's own post stays listed in a browser even when nobody reachable shares it.
            h('button.btn.primary.small', { type: 'button', disabled: post.playable === false, title: post.playable === false ? 'Nobody a browser can reach is sharing this yet. The Torflix app can play it.' : null, onclick: () => this.onPlay(post) }, 'Play'),
            likeButton(post, (on) => this.call('like', { kind: 'post', id: post.id, on }), this.onError),
            starPicker(post.myRating, this.act(async (n) => draw((await this.call('rate', { id: post.id, stars: n })).post))),
            comments,
            h(
              'button.chip',
              {
                type: 'button',
                class: post.reposted ? 'on' : '',
                disabled: post.mine || post.reposted,
                title: post.mine ? 'Your own post' : post.reposted ? 'You reposted this' : 'Put it on your profile and in your followers’ feeds',
                onclick: this.act(async () => {
                  await this.call('repost', { id: post.id });
                  draw({ ...post, reposted: true, reposts: post.reposts + 1 });
                  this.onNotice('Reposted to your profile.');
                }),
              },
              `${post.reposted ? 'Reposted' : 'Repost'} ${post.reposts}`,
            ),
            h(
              'button.chip',
              {
                type: 'button',
                onclick: this.act(async () => {
                  await navigator.clipboard.writeText(post.magnet);
                  this.onNotice('Magnet link copied.');
                }),
              },
              'Share',
            ),
            h('span.spacer'),
            mineToRemove
              ? h(
                  'button.chip',
                  {
                    type: 'button',
                    onclick: this.act(async () => {
                      await this.call('remove', { id: post.repost?.mine ? post.repost.id : post.id });
                      li.remove();
                    }),
                  },
                  post.repost?.mine ? 'Undo repost' : 'Remove',
                )
              : reportMenu(async (reason) => {
                  await this.call('report', { kind: 'post', id: post.id, reason });
                  this.onNotice('Reported to the moderators. Thank you.');
                }, this.onError),
          ),
          this.moderator ? this.modTools(post, li, draw) : null,
          thread,
        ),
      );
    };
    draw(post);
    return li;
  }

  /** What a moderator can do to a post, under it. */
  modTools(post, li, draw) {
    return h(
      'div.mod-tools',
      null,
      h('span.mod-label', null, 'Moderator'),
      h(
        'button.chip',
        {
          type: 'button',
          title: post.featured ? 'Take it out of the head of the top list' : 'Put it at the head of the top list for a week',
          onclick: this.act(async () => draw((await this.call('modFeature', { id: post.id, days: post.featured ? 0 : 7 })).post)),
        },
        post.featured ? 'Unfeature' : 'Feature 7 days',
      ),
      post.mine
        ? null
        : h(
            'button.chip.danger',
            {
              type: 'button',
              onclick: this.act(async () => {
                if (!confirm(`Remove “${post.title}” for everyone?`)) return;
                await this.call('remove', { id: post.id });
                li.remove();
                this.onNotice('Post removed.');
              }),
            },
            'Remove post',
          ),
    );
  }

  memberLink(address, name) {
    return h('button.member', { type: 'button', title: address, onclick: () => this.openProfile(address) }, name);
  }

  // ----- moderation -----

  renderModeration(items, members, entries) {
    const owner = this.status.account.role === 'owner';
    const settle = (item, action, li) =>
      this.act(async () => {
        if (action === 'remove' && !confirm('Remove it for everyone?')) return;
        await this.call('modResolve', { kind: item.kind, id: item.id, action });
        li.remove();
        this.onNotice(action === 'remove' ? 'Removed.' : 'Kept. Its reports are cleared.');
      });
    const address = h('input', { type: 'text', placeholder: 'A member’s wallet address', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Wallet address' });
    replace(
      this.body,
      h('p.hint.community-note', null, 'Reports remove nothing by themselves. What members reported waits here until a moderator keeps it or removes it.'),
      h('h3.community-section', null, `Reported (${items.length})`),
      items.length === 0
        ? h('p.community-empty', null, 'Nothing is waiting.')
        : h(
            'ol.post-list',
            null,
            items.map((item) => {
              const li = h('li.community-card.post');
              const it = item.item;
              replace(
                li,
                h(
                  'div.post-main',
                  null,
                  h('p.post-repost', null, `${item.kind[0].toUpperCase()}${item.kind.slice(1)} · ${plural(item.reports, 'report')}: ${Object.entries(item.reasons).map(([r, n]) => `${REASON_LABEL[r] ?? r} ${n}`).join(', ')}`),
                  h('h3.post-title', null, item.kind === 'post' ? it.title : item.kind === 'review' ? `${'★'.repeat(it.stars)} ${it.name}` : 'Comment'),
                  h('p.post-meta', null, this.memberLink(it.author, it.authorName), ` · ${ago(it.createdAt)}`),
                  (it.note ?? it.text) ? h('p.post-note', null, it.note ?? it.text) : null,
                  item.notes.length > 0 ? h('ul.report-notes', null, item.notes.map((n) => h('li', null, `“${n}”`))) : null,
                  h(
                    'div.post-actions',
                    null,
                    item.kind === 'post' ? h('button.chip', { type: 'button', onclick: () => this.onPlay(it) }, 'Play it') : null,
                    h('button.btn.secondary.small', { type: 'button', onclick: settle(item, 'keep', li) }, 'Keep'),
                    h('button.btn.secondary.small.danger', { type: 'button', onclick: settle(item, 'remove', li) }, 'Remove'),
                    h(
                      'button.chip.danger',
                      {
                        type: 'button',
                        title: 'The member can still read, and can no longer post, rate or comment',
                        onclick: this.act(async () => {
                          if (!confirm(`Ban ${it.authorName} and remove all their posts?`)) return;
                          await this.call('modBan', { address: it.author, reason: Object.keys(item.reasons)[0], removePosts: true });
                          this.onNotice(`${it.authorName} is banned.`);
                          this.load();
                        }),
                      },
                      'Ban member',
                    ),
                  ),
                ),
              );
              return li;
            }),
          ),
      h('h3.community-section', null, 'Moderators'),
      h(
        'ul.mod-list',
        null,
        members.map((m) =>
          h(
            'li',
            null,
            this.memberLink(m.address, m.name),
            h('span.chip', null, ROLE_LABEL[m.role]),
            owner && m.role === 'moderator'
              ? h(
                  'button.chip.danger',
                  {
                    type: 'button',
                    onclick: this.act(async () => {
                      await this.call('setModerator', { address: m.address, on: false });
                      this.load();
                    }),
                  },
                  'Remove',
                )
              : null,
          ),
        ),
      ),
      owner
        ? h(
            'form.inline-form',
            {
              onsubmit: (e) => {
                e.preventDefault();
                this.act(async () => {
                  await this.call('setModerator', { address: address.value.trim(), on: true });
                  this.onNotice('Moderator added.');
                  this.load();
                })();
              },
            },
            address,
            h('button.btn.secondary.small', { type: 'submit' }, 'Make moderator'),
          )
        : null,
      h('h3.community-section', null, 'What moderators did'),
      entries.length === 0 ? h('p.community-empty', null, 'Nothing yet.') : h('ul.mod-log', null, entries.map((e) => h('li', null, h('span.comment-age', null, `${ago(e.at)} · `), `${e.by ? short(e.by) : 'tools'} · ${e.action} · ${e.what.startsWith('member:') ? `member ${short(e.what.slice(7))}` : e.what.replace(':', ' ')}${e.note ? ` · ${e.note}` : ''}`))),
    );
  }

  // ----- profiles -----

  renderProfile({ user, following, mine, posts, reviews = [] }) {
    const owner = this.status.account.role === 'owner';
    let tools = null;
    if (mine) {
      const name = h('input', { type: 'text', value: this.status.account.name && !this.status.account.name.includes('…') ? this.status.account.name : '', placeholder: 'Name (3 to 20 letters, digits, _)', maxlength: '20', 'aria-label': 'Name' });
      const bio = h('input', { type: 'text', value: user.bio, placeholder: 'A line about you', maxlength: '160', 'aria-label': 'About you' });
      tools = h(
        'div.profile-tools',
        null,
        h(
          'form.inline-form',
          {
            onsubmit: (e) => {
              e.preventDefault();
              this.act(async () => {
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
          'div.post-actions',
          null,
          this.status.account.wallet
            ? null
            : h(
                'button.chip',
                {
                  type: 'button',
                  title: 'The key is the account: whoever has it can sign in as you. Keep it somewhere safe.',
                  onclick: this.act(async () => {
                    await navigator.clipboard.writeText(await this.call('exportKey'));
                    this.onNotice('Wallet key copied. Whoever has it can sign in as you: keep it safe, and clear your clipboard.');
                  }),
                },
                'Copy my wallet key',
              ),
          h(
            'button.chip',
            {
              type: 'button',
              onclick: this.act(async () => {
                if (!this.status.account.wallet && !confirm('Remove the account from this device? Without a copy of its wallet key you cannot sign in to it again.')) return;
                this.status = await this.call('signOut', { forget: true });
                this.tab = 'foryou';
                this.renderHead();
                this.renderGate();
              }),
            },
            'Remove account from this device',
          ),
        ),
      );
    } else {
      tools = h(
        'div.post-actions',
        null,
        h(
          'button.btn.small',
          {
            type: 'button',
            class: following ? 'secondary' : 'primary',
            onclick: this.act(async () => {
              await this.call('follow', { address: user.address, on: !following });
              this.load();
            }),
          },
          following ? 'Following' : 'Follow',
        ),
        this.moderator && user.role === 'member'
          ? h(
              'button.chip.danger',
              {
                type: 'button',
                title: user.banned ? 'Let this member post, rate and comment again' : 'The member can still read, and can no longer post, rate or comment',
                onclick: this.act(async () => {
                  if (!user.banned && !confirm(`Ban ${user.name}?`)) return;
                  await this.call('modBan', { address: user.address, on: !user.banned });
                  this.load();
                }),
              },
              user.banned ? 'Lift the ban' : 'Ban member',
            )
          : null,
        owner && user.role !== 'owner'
          ? h(
              'button.chip',
              {
                type: 'button',
                onclick: this.act(async () => {
                  await this.call('setModerator', { address: user.address, on: user.role !== 'moderator' });
                  this.load();
                }),
              },
              user.role === 'moderator' ? 'Remove as moderator' : 'Make moderator',
            )
          : null,
      );
    }
    replace(
      this.body,
      h(
        'div.community-card.profile',
        null,
        h('h3.profile-name', null, user.name, ROLE_LABEL[user.role] ? h('span.chip.on.post-badge', null, ROLE_LABEL[user.role]) : null, user.banned ? h('span.chip.post-badge', null, 'Banned') : null),
        h('p.post-meta', { title: user.address }, `${short(user.address)} · ${plural(user.posts, 'post')} · ${plural(user.followers, 'follower')} · following ${user.following}`),
        user.bio ? h('p.post-note', null, user.bio) : null,
        tools,
      ),
      posts.length === 0 ? h('p.community-empty', null, mine ? 'Your posts and reposts appear here.' : 'No posts yet.') : h('ol.post-list', null, posts.map((p) => this.card(p))),
      reviews.length > 0
        ? [
            h('h3.community-section', null, 'Reviews'),
            h(
              'ul.reviews',
              null,
              reviews.map((r) => h('li.community-card.review', null, h('p.comment-by', null, h('span.review-stars', { 'aria-label': plural(r.stars, 'star') }, '★'.repeat(r.stars)), ` ${r.name}`, h('span.comment-age', null, ` · ${ago(r.createdAt)}`)), r.text ? h('p.comment-text', null, r.text) : null)),
            ),
          ]
        : null,
    );
  }
}
