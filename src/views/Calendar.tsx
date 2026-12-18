import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type KeyboardCodes,
  type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { CalendarDays, ChevronLeft, ChevronRight, ExternalLink, Plus, StickyNote, X } from "lucide-react";
import type { FunctionReturnType } from "convex/server";
import { FacebookIcon, InstagramIcon } from "@/components/icons";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { addDays, addMonths, canMoveTo, dayKey, moveToDay, parseDayKey, startOfMonth, type Movable } from "@/lib/calendar";
import { errorMessage } from "@/lib/errors";
import { openExternal } from "@/lib/external";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { STATUS_LABEL } from "@/lib/posts";

type Post = FunctionReturnType<typeof api.posts.listRange>[number];
type Note = FunctionReturnType<typeof api.notes.listRange>[number];
type Item = { kind: "note"; note: Note } | { kind: "post"; post: Post };
type Selection = { kind: "post"; id: Id<"posts"> } | { kind: "note"; id: Id<"notes"> } | { kind: "newNote"; date: string };
// `now` is fixed when the drag starts so the allowed days don't shift mid-drag.
type Dragging = { item: Item; now: number };

const CELLS = 42; // 6 weeks, so the grid always has the same number of rows
const NOTE_PREVIEW_WORDS = 5;

const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const preview = (body: string) => body.split(/\s+/).slice(0, NOTE_PREVIEW_WORDS).join(" ");
const longDay = (key: string) => parseDayKey(key).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

const itemId = (item: Item) => (item.kind === "note" ? item.note._id : item.post._id);
const itemDay = (item: Item) => (item.kind === "note" ? item.note.date : dayKey(new Date(item.post.scheduledAt)));
const itemLabel = (item: Item) => (item.kind === "note" ? `note "${preview(item.note.body)}"` : `${time(item.post.scheduledAt)} post`);
// Published, failed, canceled and in-flight posts stay where they happened.
const isMovable = (item: Item) => item.kind === "note" || item.post.status === "scheduled";
const asMovable = (item: Item): Movable => (item.kind === "note" ? { kind: "note" } : { kind: "post", scheduledAt: item.post.scheduledAt });
const draggedItem = (active: Active) => active.data.current as Item;

// Enter still opens a chip's details; Space picks it up.
const KEYBOARD_CODES: KeyboardCodes = { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] };
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** Arrow keys jump a keyboard drag to the neighbouring day instead of nudging it a few pixels. */
const nextDay: KeyboardCoordinateGetter = (event, { context: { collisionRect, droppableRects }, currentCoordinates }) => {
  const direction = ARROWS[event.code];
  if (!direction || !collisionRect) return undefined;
  event.preventDefault();
  const [dirX, dirY] = direction;
  const fromX = collisionRect.left + collisionRect.width / 2;
  const fromY = collisionRect.top + collisionRect.height / 2;
  let best: { dx: number; dy: number; score: number } | null = null;
  for (const rect of droppableRects.values()) {
    const dx = rect.left + rect.width / 2 - fromX;
    const dy = rect.top + rect.height / 2 - fromY;
    const along = dx * dirX + dy * dirY;
    const across = Math.abs(dx * dirY) + Math.abs(dy * dirX);
    // Only days that lie in the arrow's direction, the straightest and closest first.
    if (along <= 1 || across >= along) continue;
    const score = along + 2 * across;
    if (!best || score < best.score) best = { dx, dy, score };
  }
  return best ? { x: currentCoordinates.x + best.dx, y: currentCoordinates.y + best.dy } : currentCoordinates;
};

// A pointer drops on the day under it, or nowhere. Keyboard drags have no pointer,
// so they take the day the chip is centred on.
const dayUnderDrag: CollisionDetection = (args) => (args.pointerCoordinates ? pointerWithin(args) : closestCenter(args));

const label = (active: Active) => itemLabel(draggedItem(active));
const announcements: Announcements = {
  onDragStart: ({ active }) => `Picked up ${label(active)}.`,
  onDragOver: ({ active, over }) => (over ? `${label(active)} is over ${longDay(String(over.id))}.` : `${label(active)} is not over a day.`),
  onDragEnd: ({ active, over }) => (over ? `${label(active)} dropped on ${longDay(String(over.id))}.` : `${label(active)} dropped.`),
  onDragCancel: ({ active }) => `Moving ${label(active)} was canceled.`,
};
const screenReaderInstructions = {
  draggable: "To move a scheduled post or a note, press Space, use the arrow keys to pick a day, then press Space to drop it or Escape to cancel.",
};

// Month navigation re-subscribes and briefly yields undefined; keep the last
// result on screen so the grid doesn't flash empty on every arrow click.
function useLatest<T>(value: T | undefined): T | null {
  const [cached, setCached] = useState<T | null>(null);
  if (value !== undefined && value !== cached) setCached(value);
  return value ?? cached;
}

function bucketByDay<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

export default function Calendar({ sessionToken, profileId }: { sessionToken: string; profileId: Id<"profiles"> }) {
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const [selection, setSelection] = useState<Selection | null>(null);
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const detail = useRef<HTMLDivElement>(null);

  // Weeks start Sunday, so getDay() is the offset back to the grid's first cell.
  const gridStart = useMemo(() => addDays(startOfMonth(month), -startOfMonth(month).getDay()), [month]);
  const days = useMemo(() => Array.from({ length: CELLS }, (_, i) => addDays(gridStart, i)), [gridStart]);

  const gridEnd = addDays(gridStart, CELLS);
  const visible = useLatest(
    useQuery(api.posts.listRange, { sessionToken, profileId, start: gridStart.getTime(), end: gridEnd.getTime() }),
  );
  const notes = useLatest(useQuery(api.notes.listRange, { sessionToken, profileId, start: dayKey(gridStart), end: dayKey(gridEnd) }));

  // Optimistic, so a dropped chip lands on its new day at once and snaps back if the server refuses.
  const reschedule = useMutation(api.posts.reschedule).withOptimisticUpdate((store, { postId, scheduledAt }) => {
    for (const { args, value } of store.getAllQueries(api.posts.listRange)) {
      if (value) store.setQuery(api.posts.listRange, args, value.map((p) => (p._id === postId ? { ...p, scheduledAt } : p)));
    }
  });
  const moveNote = useMutation(api.notes.move).withOptimisticUpdate((store, { noteId, date }) => {
    for (const { args, value } of store.getAllQueries(api.notes.listRange)) {
      if (value) store.setQuery(api.notes.listRange, args, value.map((n) => (n._id === noteId ? { ...n, date } : n)));
    }
  });

  const sensors = useSensors(
    // A few pixels of travel before a drag starts, so a click still opens the details.
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { keyboardCodes: KEYBOARD_CODES, coordinateGetter: nextDay }),
  );

  const byDay = useMemo(() => {
    const map = bucketByDay(visible ?? [], (post) => dayKey(new Date(post.scheduledAt)));
    for (const list of map.values()) list.sort((a, b) => a.scheduledAt - b.scheduledAt);
    return map;
  }, [visible]);
  const notesByDay = useMemo(() => bucketByDay(notes ?? [], (note) => note.date), [notes]);

  const selectedPost = selection?.kind === "post" ? (visible?.find((p) => p._id === selection.id) ?? null) : null;
  const selectedNote = selection?.kind === "note" ? (notes?.find((n) => n._id === selection.id) ?? null) : null;
  const newNoteDate = selection?.kind === "newNote" ? selection.date : null;
  const hasDetail = selectedPost !== null || selectedNote !== null || newNoteDate !== null;
  useEffect(() => {
    if (hasDetail) detail.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [hasDetail, selection]);

  function goto(next: Date) {
    setMonth(next);
    setSelection(null);
    setMoveError(null);
  }

  function handleDragStart({ active }: DragStartEvent) {
    setMoveError(null);
    setDragging({ item: draggedItem(active), now: Date.now() });
  }

  async function handleDragEnd({ active, over }: DragEndEvent) {
    setDragging(null);
    if (!over) return;
    const item = draggedItem(active);
    const day = String(over.id);
    if (day === itemDay(item) || !canMoveTo(asMovable(item), day, Date.now())) return;
    try {
      if (item.kind === "note") await moveNote({ sessionToken, noteId: item.note._id, date: day });
      else await reschedule({ sessionToken, postId: item.post._id, scheduledAt: moveToDay(item.post.scheduledAt, day) });
    } catch (e) {
      setMoveError(errorMessage(e));
    }
  }

  const todayKey = dayKey(new Date());
  const thisMonth = startOfMonth(new Date()).getTime() === month.getTime();

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2">
          <CalendarDays className="size-4" /> Calendar
        </CardTitle>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => goto(addMonths(month, -1))}>
            <ChevronLeft />
          </Button>
          <span className="min-w-40 text-center text-sm font-medium">
            {month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}
          </span>
          <Button variant="ghost" size="icon-sm" aria-label="Next month" onClick={() => goto(addMonths(month, 1))}>
            <ChevronRight />
          </Button>
          <Button variant="outline" size="sm" className="ml-2" disabled={thisMonth} onClick={() => goto(startOfMonth(new Date()))}>
            Today
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {visible === null ? (
          <Skeleton className="h-96 w-full" />
        ) : (
          <>
            {moveError && <p className="text-destructive mb-2 text-sm">{moveError}</p>}
            <div className="text-muted-foreground mb-1 grid grid-cols-7 text-xs">
              {days.slice(0, 7).map((d) => (
                <div key={d.getDay()} className="px-1 py-1 font-medium">
                  {d.toLocaleDateString(undefined, { weekday: "short" })}
                </div>
              ))}
            </div>
            <DndContext
              sensors={sensors}
              collisionDetection={dayUnderDrag}
              accessibility={{ announcements, screenReaderInstructions }}
              onDragStart={handleDragStart}
              onDragEnd={(event) => void handleDragEnd(event)}
              onDragCancel={() => setDragging(null)}
            >
              <div className="bg-border grid grid-cols-7 gap-px overflow-hidden rounded-md border">
                {days.map((day) => {
                  const key = dayKey(day);
                  // Notes first, then posts by time.
                  const items: Item[] = [
                    ...(notesByDay.get(key) ?? []).map((note) => ({ kind: "note" as const, note })),
                    ...(byDay.get(key) ?? []).map((post) => ({ kind: "post" as const, post })),
                  ];
                  return (
                    <DayCell
                      key={key}
                      day={day}
                      items={items}
                      outside={day.getMonth() !== month.getMonth()}
                      isToday={key === todayKey}
                      dragging={dragging}
                      selection={selection}
                      onSelect={setSelection}
                    />
                  );
                })}
              </div>
              {/* No drop animation: the optimistic update has already moved the chip. */}
              <DragOverlay dropAnimation={null}>
                {dragging && (
                  <div className={cn(chipClass(dragging.item), "cursor-grabbing shadow-lg -rotate-2")}>
                    <ChipBody item={dragging.item} />
                  </div>
                )}
              </DragOverlay>
            </DndContext>
            {byDay.size === 0 && notesByDay.size === 0 && <p className="text-muted-foreground mt-3 text-sm">Nothing on the calendar this month.</p>}
          </>
        )}

        {hasDetail && (
          <div ref={detail}>
            <Separator className="my-4" />
            {selectedPost ? (
              <Detail post={selectedPost} onClose={() => setSelection(null)} />
            ) : (
              <NoteEditor
                // Remount per note so the textarea starts from that note's text.
                key={selectedNote?._id ?? `new-${newNoteDate}`}
                sessionToken={sessionToken}
                profileId={profileId}
                note={selectedNote}
                date={selectedNote?.date ?? newNoteDate!}
                onSaved={(id) => setSelection({ kind: "note", id })}
                onClose={() => setSelection(null)}
              />
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function DayCell({
  day,
  items,
  outside,
  isToday,
  dragging,
  selection,
  onSelect,
}: {
  day: Date;
  items: Item[];
  outside: boolean;
  isToday: boolean;
  dragging: Dragging | null;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}) {
  const key = dayKey(day);
  const { setNodeRef, isOver } = useDroppable({ id: key });
  const allowed = dragging !== null && canMoveTo(asMovable(dragging.item), key, dragging.now);
  const target = isOver && allowed && key !== itemDay(dragging.item);

  return (
    <div
      ref={setNodeRef}
      className={cn(
        "group bg-card relative flex min-h-24 flex-col gap-1.5 p-1",
        outside && "bg-muted/40",
        dragging && !allowed && "opacity-40",
        target && "bg-primary/5 ring-primary ring-2 ring-inset",
      )}
    >
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-label="Add note"
          title="Add note"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
          onClick={() => onSelect({ kind: "newNote", date: key })}
        >
          <Plus className="size-4" />
        </button>
        <span
          className={cn(
            "flex size-5 items-center justify-center rounded-full text-xs",
            outside && "text-muted-foreground",
            isToday && "bg-primary text-primary-foreground font-medium",
          )}
        >
          {day.getDate()}
        </span>
      </div>
      {items.map((item) => (
        <ItemChip
          key={itemId(item)}
          item={item}
          selected={selection !== null && selection.kind === item.kind && selection.id === itemId(item)}
          onSelect={() => onSelect(item.kind === "note" ? { kind: "note", id: item.note._id } : { kind: "post", id: item.post._id })}
        />
      ))}
      {target && (
        <div className="bg-primary text-primary-foreground pointer-events-none absolute inset-x-1 bottom-1 rounded-md py-0.5 text-center text-xs font-medium">
          {day.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}
          {dragging.item.kind === "post" && ` · ${time(moveToDay(dragging.item.post.scheduledAt, key))}`}
        </div>
      )}
    </div>
  );
}

function chipTint(item: Item): string {
  if (item.kind === "note") return "bg-note/20 text-foreground hover:bg-note/35";
  const { status } = item.post;
  if (status === "published") return "bg-teal/15 text-foreground hover:bg-teal/25";
  if (status === "failed" || status === "partially_failed") return "bg-destructive/15 text-foreground hover:bg-destructive/25";
  if (status === "canceled") return "text-muted-foreground line-through";
  return "bg-primary/10 text-foreground hover:bg-primary/20";
}

const chipClass = (item: Item) => cn("flex w-full items-center gap-1 rounded px-1 py-1 text-left text-xs", chipTint(item));

function ChipBody({ item }: { item: Item }) {
  if (item.kind === "note") {
    return (
      <>
        <StickyNote className="size-3 shrink-0" />
        <span className="truncate">{preview(item.note.body)}</span>
      </>
    );
  }
  const { post } = item;
  return (
    <>
      {post.targets.facebook && <FacebookIcon className="size-3 shrink-0" />}
      {post.targets.instagram && <InstagramIcon className="size-3 shrink-0" />}
      <span className="truncate">{time(post.scheduledAt)}</span>
    </>
  );
}

function ItemChip({ item, selected, onSelect }: { item: Item; selected: boolean; onSelect: () => void }) {
  const movable = isMovable(item);
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: itemId(item), data: item, disabled: !movable });
  return (
    <button
      type="button"
      ref={setNodeRef}
      // Fixed chips stay plain buttons: no "draggable" role for screen readers.
      {...(movable ? attributes : {})}
      {...listeners}
      onClick={onSelect}
      title={item.kind === "note" ? item.note.body : item.post.caption || "No caption"}
      className={cn(
        chipClass(item),
        movable && "cursor-grab",
        selected && "ring-ring ring-2",
        // The chip's old spot while it's being dragged.
        isDragging && "outline-primary bg-transparent opacity-60 outline-1 -outline-offset-1 outline-dashed",
      )}
    >
      <ChipBody item={item} />
    </button>
  );
}

function NoteEditor({
  sessionToken,
  profileId,
  note,
  date,
  onSaved,
  onClose,
}: {
  sessionToken: string;
  profileId: Id<"profiles">;
  note: Note | null;
  date: string;
  onSaved: (id: Id<"notes">) => void;
  onClose: () => void;
}) {
  const create = useMutation(api.notes.create);
  const update = useMutation(api.notes.update);
  const remove = useMutation(api.notes.remove);
  const [body, setBody] = useState(note?.body ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(fn: () => Promise<void>) {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    act(async () => {
      if (note) await update({ sessionToken, noteId: note._id, body });
      else onSaved(await create({ sessionToken, profileId, date, body }));
    });

  return (
    <div className="flex gap-4">
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <StickyNote className="text-note size-4" />
          {parseDayKey(date).toLocaleDateString(undefined, { dateStyle: "full" })}
        </div>
        <Textarea autoFocus value={body} onChange={(e) => setBody(e.target.value)} placeholder="Write a note for this day…" className="min-h-24" />
        {error && <p className="text-destructive text-xs">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy || !body.trim() || body === note?.body} onClick={() => void save()}>
            Save
          </Button>
          {note && (
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void act(async () => {
                await remove({ sessionToken, noteId: note._id });
                onClose();
              })}
            >
              Delete
            </Button>
          )}
        </div>
      </div>
      <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
        <X />
      </Button>
    </div>
  );
}

function Detail({ post, onClose }: { post: Post; onClose: () => void }) {
  const thumb = post.media[0];
  const links = [
    { channel: "facebook" as const, label: "Open on Facebook", icon: <FacebookIcon />, state: post.facebook },
    { channel: "instagram" as const, label: "Open on Instagram", icon: <InstagramIcon />, state: post.instagram },
  ].filter((l) => post.targets[l.channel]);

  return (
    <div className="flex gap-4">
      <div className="bg-muted size-20 shrink-0 overflow-hidden rounded-md">
        {thumb?.url &&
          (thumb.kind === "image" ? (
            <img src={thumb.url} alt="" className="size-full object-cover" />
          ) : (
            <video src={thumb.url} className="size-full object-cover" muted />
          ))}
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={post.status === "failed" || post.status === "partially_failed" ? "destructive" : post.status === "published" ? "default" : "secondary"}>
            {STATUS_LABEL[post.status]}
          </Badge>
          {links.map((l) => (
            <Badge key={l.channel} variant="outline" title={l.state?.error}>
              {l.icon} {l.state?.status ?? "pending"}
            </Badge>
          ))}
          {post.demo && <Badge variant="secondary">Demo</Badge>}
          <span className="text-muted-foreground text-xs">
            {new Date(post.scheduledAt).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}
          </span>
        </div>

        <p className="text-sm whitespace-pre-wrap">{post.caption || <span className="text-muted-foreground">No caption</span>}</p>
        {post.igCaption && (
          <p className="text-muted-foreground text-xs whitespace-pre-wrap">
            <InstagramIcon className="mr-1 inline size-3" />
            {post.igCaption}
          </p>
        )}
        {post.fbCaption && (
          <p className="text-muted-foreground text-xs whitespace-pre-wrap">
            <FacebookIcon className="mr-1 inline size-3" />
            {post.fbCaption}
          </p>
        )}
        {(post.fbFirstComment || post.igFirstComment) && (
          <p className="text-muted-foreground text-xs whitespace-pre-wrap">
            <span className="font-medium">First comment: </span>
            {post.fbFirstComment ?? post.igFirstComment}
          </p>
        )}
        {post.lastError && <p className="text-destructive text-xs">{post.lastError}</p>}

        <div className="flex flex-wrap gap-2 pt-1">
          {links.map((l) =>
            l.state?.permalink ? (
              <Button key={l.channel} variant="outline" size="sm" onClick={() => void openExternal(l.state!.permalink!)}>
                {l.icon} {l.label} <ExternalLink />
              </Button>
            ) : l.state?.status === "published" ? (
              <span key={l.channel} className="text-muted-foreground text-xs">
                No link recorded for {l.channel === "facebook" ? "Facebook" : "Instagram"}.
              </span>
            ) : null,
          )}
        </div>
      </div>
      <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
        <X />
      </Button>
    </div>
  );
}
