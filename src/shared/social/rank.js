// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The order of the "For you" feed. Each post gets a score from what members did with it,
// worth less the older it is, and the list is then spread so no one member fills it:
//
//   engagement   a play is the faintest sign (it costs nothing), a rating says more and says
//                which way, a repost puts the member's own name to it, a comment is a
//                conversation: the order of weights the old Twitter ranking used (reply above
//                repost above like)
//   age          halves the score every HALF_LIFE_HOURS, so a quiet new post can pass a busy
//                old one
//   network      posts by members the reader follows count for more
//   diversity    each further post by the same member in one feed counts for less
//
// Every weight is a constant here, so the feed can be tuned in one place.

export const WEIGHTS = { play: 0.2, like: 0.5, rating: 0.5, repost: 1, comment: 2 };
export const HALF_LIFE_HOURS = 12;
export const FOLLOWING_BOOST = 1.5;
export const SAME_AUTHOR_FACTOR = 0.6;
/** Comments count up to here: a long argument under one post is not that much more interest. */
const COMMENT_CAP = 20;

/** A post's score at `now` for a reader who follows `following` (a Set of addresses). */
export function score(post, { now, following = new Set() }) {
  const ratings = post.ratings ?? 0;
  // A rating pulls with its stars: five stars count in full, one star counts against.
  const liked = ratings > 0 ? ((post.stars ?? 0) / ratings - 2.5) / 2.5 : 0;
  const engagement = WEIGHTS.play * (post.plays ?? 0) + WEIGHTS.like * (post.likes ?? 0) + WEIGHTS.rating * ratings * liked + WEIGHTS.repost * (post.reposts ?? 0) + WEIGHTS.comment * Math.min(post.comments ?? 0, COMMENT_CAP);
  const ageHours = Math.max(0, now - post.createdAt) / 3_600_000;
  const fresh = 0.5 ** (ageHours / HALF_LIFE_HOURS);
  return Math.max(0.05, 1 + engagement) * fresh * (following.has(post.author) ? FOLLOWING_BOOST : 1);
}

/** The posts in feed order, best first. */
export function rank(posts, opts) {
  const left = posts.map((post) => ({ post, score: score(post, opts) }));
  const seen = new Map();
  const out = [];
  while (left.length > 0) {
    let best = 0;
    for (let i = 1; i < left.length; i++) {
      if (left[i].score * SAME_AUTHOR_FACTOR ** (seen.get(left[i].post.author) ?? 0) > left[best].score * SAME_AUTHOR_FACTOR ** (seen.get(left[best].post.author) ?? 0)) best = i;
    }
    const [picked] = left.splice(best, 1);
    seen.set(picked.post.author, (seen.get(picked.post.author) ?? 0) + 1);
    out.push(picked.post);
  }
  return out;
}
