import { closestCenter, type CollisionDetection } from "@dnd-kit/core";

/** Holds a dragged agent among the rows it lists with, so a drag never crosses into Hidden or out. */
export function createAgentCollisionDetection(
  listKeys: readonly string[] | null,
): CollisionDetection {
  if (listKeys === null) return closestCenter;
  const peers = new Set<unknown>(listKeys);
  return (args) =>
    closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter(({ id }) => peers.has(id)),
    });
}
