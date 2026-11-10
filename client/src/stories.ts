import { create } from "zustand";
import { del, get, post, put, upload } from "./api";
import { errorText, translate } from "./i18n";
import { compressImage } from "./imagecompress";
import { useApp } from "./store";
import type { Message, Story, StoryGroup } from "./types";

// Stories: who has some, which are watched, the open viewer and a story being made.

interface StoriesState {
  groups: StoryGroup[];
  loaded: boolean;
  /** The viewer: the people in the order they are shown, whose stories are open and which one. */
  open: { users: number[]; user: number; index: number } | null;
  /** A picked photo or video waiting in the story editor. */
  draft: File | null;
  /** More picked files, shared one after another. */
  queue: File[];
  /** A highlight or the archive playing instead of the live stories. */
  album: StoryGroup | null;
  /** Upload progress (0..1) while a story is being shared. */
  posting: number | null;
}

export const useStories = create<StoriesState>(() => ({
  groups: [],
  loaded: false,
  open: null,
  draft: null,
  queue: [],
  album: null,
  posting: null,
}));

/** The stories the open viewer steps through: a highlight as it is, live ones within their day. */
export const storiesOf = (g: StoryGroup | undefined, album: boolean): Story[] =>
  album ? g?.stories || [] : live(g);

/** Plays a highlight (or archived stories), which may be older than a day. */
export function openAlbum(group: StoryGroup, index = 0) {
  if (!group.stories.length) return;
  useStories.setState({
    album: group,
    open: { users: [group.user.id], user: group.user.id, index },
  });
}

/** The stories of a person that are still within their day. */
export const live = (g: StoryGroup | undefined): Story[] =>
  g ? g.stories.filter((s) => s.expiresAt > Date.now()) : [];

export const hasUnseen = (g: StoryGroup) => live(g).some((s) => !s.seen);

let loading: Promise<void> | null = null;
let again = false;

export function loadStories(): Promise<void> {
  if (loading) {
    again = true;
    return loading;
  }
  loading = get<StoryGroup[]>("/api/stories")
    .then((groups) => useStories.setState({ groups, loaded: true }))
    .catch(() => {})
    .finally(() => {
      loading = null;
      if (again) {
        again = false;
        loadStories();
      }
    });
  return loading;
}

let soon = 0;
/** Several changes in a row (a burst of views) load the list once. */
export function loadStoriesSoon() {
  window.clearTimeout(soon);
  soon = window.setTimeout(loadStories, 500);
}

const firstUnseen = (list: Story[]) =>
  Math.max(
    0,
    list.findIndex((s) => !s.seen),
  );

/** Opens a person's stories at the first one not watched yet, then goes on to the next people. */
export function openStories(userId: number, storyId?: number) {
  const groups = useStories.getState().groups.filter((g) => live(g).length);
  const g = groups.find((x) => x.user.id === userId);
  if (!g) return false;
  const list = live(g);
  const at = storyId ? list.findIndex((s) => s.id === storyId) : -1;
  if (storyId && at < 0) return false;
  const meId = useApp.getState().me?.id;
  // Your own stories play on their own; other people's run on into the next person's.
  const users =
    userId === meId || storyId
      ? [userId]
      : groups.map((x) => x.user.id).filter((id) => id !== meId);
  useStories.setState({
    open: { users, user: userId, index: at >= 0 ? at : userId === meId ? 0 : firstUnseen(list) },
  });
  return true;
}

export const closeStories = () => useStories.setState({ open: null, album: null });

/**
 * Steps through the open stories: the next or previous story of this person, then the next or
 * previous person. `person` skips straight to the neighbor (a horizontal swipe). Past the last
 * story the viewer closes.
 */
export function stepStories(dir: 1 | -1, person = false) {
  const { open, groups: liveGroups, album } = useStories.getState();
  if (!open) return;
  const groups = album ? [album] : liveGroups;
  const list = storiesOf(
    groups.find((g) => g.user.id === open.user),
    !!album,
  );
  if (!person) {
    if (dir > 0 && open.index < list.length - 1)
      return useStories.setState({ open: { ...open, index: open.index + 1 } });
    if (dir < 0 && open.index > 0)
      return useStories.setState({ open: { ...open, index: open.index - 1 } });
  }
  const at = open.users.indexOf(open.user);
  for (let i = at + dir; i >= 0 && i < open.users.length; i += dir) {
    const next = storiesOf(
      groups.find((g) => g.user.id === open.users[i]),
      !!album,
    );
    if (next.length) {
      return useStories.setState({
        open: {
          ...open,
          user: open.users[i],
          index: dir > 0 ? firstUnseen(next) : person ? 0 : next.length - 1,
        },
      });
    }
  }
  if (dir > 0) closeStories();
  // Before the first story: it simply starts again (the viewer resets its progress).
  else useStories.setState({ open: { ...open, index: 0 } });
}

function patchStory(id: number, p: Partial<Story>) {
  useStories.setState((s) => ({
    groups: s.groups.map((g) =>
      g.stories.some((x) => x.id === id)
        ? { ...g, stories: g.stories.map((x) => (x.id === id ? { ...x, ...p } : x)) }
        : g,
    ),
  }));
}

export function markSeen(story: Story) {
  if (story.seen) return;
  patchStory(story.id, { seen: true });
  post(`/api/stories/${story.id}/view`).catch(() => {});
}

export async function likeStory(story: Story, liked: boolean) {
  return reactStory(story, liked ? "❤️" : "");
}

/** Answers a story with an emoji ("" takes it back). */
export async function reactStory(story: Story, emoji: string) {
  const before = { liked: story.liked, reaction: story.reaction };
  patchStory(story.id, { liked: !!emoji, reaction: emoji || undefined });
  try {
    await put(`/api/stories/${story.id}/like`, { emoji });
  } catch {
    patchStory(story.id, before);
  }
}

export async function replyStory(story: Story, text: string) {
  const m = await post<Message>(`/api/stories/${story.id}/reply`, { text });
  useApp.getState().applyMessage(m);
}

export async function deleteStory(story: Story) {
  await del(`/api/stories/${story.id}`);
  useStories.setState((s) => ({
    groups: s.groups
      .map((g) => ({ ...g, stories: g.stories.filter((x) => x.id !== story.id) }))
      .filter((g) => g.stories.length),
  }));
}

const AUDIENCE_KEY = "neochat.storyAudience";
export type StoryAudience = Story["audience"] | "close";
export function lastAudience(): StoryAudience {
  try {
    const v = localStorage.getItem(AUDIENCE_KEY);
    return v === "everyone" || v === "close" ? v : "contacts";
  } catch {
    return "contacts";
  }
}

/** Uploads the photo (made smaller first, like chat photos) or video and shares it as a story. */
export async function postStory(file: File, caption: string, audience: StoryAudience) {
  const app = useApp.getState();
  try {
    localStorage.setItem(AUDIENCE_KEY, audience);
  } catch {
    /* only a preference */
  }
  useStories.setState({ posting: 0 });
  try {
    const f = file.type.startsWith("image/") ? await compressImage(file) : file;
    const media = await upload(f, {
      onProgress: (p) => useStories.setState({ posting: p }),
    });
    const story = await post<Story>("/api/stories", {
      mediaId: media.id,
      caption,
      audience: audience === "close" ? "everyone" : audience,
      close: audience === "close",
    });
    const me = useApp.getState().me!;
    useStories.setState((s) => {
      const groups = [...s.groups];
      const i = groups.findIndex((g) => g.user.id === me.id);
      if (i >= 0) groups[i] = { ...groups[i], stories: [...groups[i].stories, story] };
      else groups.unshift({ user: me, stories: [story] });
      // Several picked at once: the next one opens in the editor.
      return { groups, posting: null, draft: s.queue[0] || null, queue: s.queue.slice(1) };
    });
    app.toast(translate(app.lang, "story.posted"));
  } catch (e) {
    useStories.setState({ posting: null });
    app.toast(errorText(app.lang, e), "error");
  }
}
