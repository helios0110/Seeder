// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Daniel Syauqi and Thaqif Rosdi

// Daily Ops planner mutation services — shared by the MCP server. Each takes a
// Viewer + typed input, performs the DB mutation, and returns a plain result.
// NO revalidatePath / redirect / FormData (those stay in the callers), mirroring
// the createDailyTaskAction / updateDailyTaskAction / deleteDailyTaskAction
// validation in lib/actions.ts.
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { isAdminTier, type Viewer } from "@/lib/auth-server";
import { canAccessProject } from "@/lib/authz";
import { formatDateKey, parseDateKey } from "@/lib/daily";
import { getDb } from "@/lib/db";
import {
  dailyTaskKindValues,
  dailyTasks,
  priorityValues,
  taskStatusValues,
} from "@/lib/db/schema";
import { createNotification } from "@/lib/notifications";
import { assertTaskInProject, optionalText } from "@/lib/services/_shared";
import { createTask } from "@/lib/services/tasks";

const plannedDateField = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe("Planned date as YYYY-MM-DD, e.g. 2026-12-14.");

export const createDailyTaskInputSchema = z.object({
  title: z.string().trim().min(1).max(140),
  description: optionalText,
  plannedDate: plannedDateField,
  kind: z.enum(dailyTaskKindValues).default("adhoc"),
  status: z.enum(taskStatusValues).default("todo"),
  priority: z.enum(priorityValues).default("medium"),
  projectId: optionalText.describe(
    "Project id to link this item to (an id, not a name). Required when kind is 'project'.",
  ),
  linkedTaskId: optionalText.describe(
    "Pull: an existing board task id (from list-tasks) to show on the day — must belong to projectId.",
  ),
  bindToBoard: z
    .boolean()
    .optional()
    .describe(
      "Push: when true and linkedTaskId is omitted, also create a new card on the project's board and link it. CONFIRM with the user.",
    ),
});
export type CreateDailyTaskInput = z.infer<typeof createDailyTaskInputSchema>;

export const updateDailyTaskInputSchema = z.object({
  dailyTaskId: z.string().min(1),
  title: z.string().trim().min(1).max(140),
  description: optionalText,
  status: z.enum(taskStatusValues),
  priority: z.enum(priorityValues),
  plannedDate: plannedDateField.optional().describe(
    "Move the item to another day (YYYY-MM-DD). Omit to keep the current day.",
  ),
});
export type UpdateDailyTaskInput = z.infer<typeof updateDailyTaskInputSchema>;

export const deleteDailyTaskInputSchema = z.object({
  dailyTaskId: z.string().min(1),
});
export type DeleteDailyTaskInput = z.infer<typeof deleteDailyTaskInputSchema>;

async function getNextDailyTaskSortOrder(ownerId: string, plannedDate: Date) {
  const db = getDb();
  const [latest] = await db
    .select({ sortOrder: dailyTasks.sortOrder })
    .from(dailyTasks)
    .where(
      and(
        eq(dailyTasks.ownerId, ownerId),
        eq(dailyTasks.plannedDate, plannedDate),
      ),
    )
    .orderBy(desc(dailyTasks.sortOrder))
    .limit(1);
  return (latest?.sortOrder ?? -1) + 1;
}

async function assertDailyTaskAccess(dailyTaskId: string, viewer: Viewer) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(dailyTasks)
    .where(eq(dailyTasks.id, dailyTaskId))
    .limit(1);
  if (!row || (row.ownerId !== viewer.id && !isAdminTier(viewer.role))) {
    throw new Error("Daily task not found.");
  }
  return row;
}

export async function createDailyTask(
  viewer: Viewer,
  input: CreateDailyTaskInput,
): Promise<{
  dailyTask: {
    id: string;
    plannedDate: string;
    title: string;
    kind: string;
    projectId: string | null;
    linkedTaskId: string | null;
  };
}> {
  const db = getDb();
  const now = new Date();
  const plannedDate = parseDateKey(input.plannedDate);
  const ownerId = viewer.id;

  let projectId: string | null = null;
  let linkedTaskId: string | null = null;

  if (input.kind === "project") {
    if (!input.projectId) {
      throw new Error("Pick a project for a project task.");
    }
    projectId = input.projectId;

    if (input.linkedTaskId) {
      // Pull: reference an existing board task as a live reference.
      if (!(await canAccessProject(viewer, projectId))) {
        throw new Error("Project not found.");
      }
      await assertTaskInProject(input.linkedTaskId, projectId);
      linkedTaskId = input.linkedTaskId;
    } else if (input.bindToBoard) {
      // Push: create a fresh card on the project's Execution Board (Member-level,
      // same as the board's New Task) and link the planner item to it.
      const { taskId } = await createTask(viewer, {
        projectId,
        title: input.title,
        description: input.description,
        priority: input.priority,
        assigneeId: ownerId,
      });
      linkedTaskId = taskId;
    }
    // else: project item left unbound — grouping only, no board card.
  }

  const sortOrder = await getNextDailyTaskSortOrder(ownerId, plannedDate);
  const dailyTaskId = crypto.randomUUID();

  await db.insert(dailyTasks).values({
    id: dailyTaskId,
    ownerId,
    createdById: viewer.id,
    plannedDate,
    title: input.title,
    description: input.description ?? null,
    status: input.status,
    priority: input.priority,
    kind: input.kind,
    projectId,
    linkedTaskId,
    sortOrder,
    batchId: null,
    createdAt: now,
    updatedAt: now,
  });

  return {
    dailyTask: {
      id: dailyTaskId,
      plannedDate: formatDateKey(plannedDate),
      title: input.title,
      kind: input.kind,
      projectId,
      linkedTaskId,
    },
  };
}

export async function updateDailyTask(
  viewer: Viewer,
  input: UpdateDailyTaskInput,
): Promise<{ dailyTask: { id: string; plannedDate: string } }> {
  const db = getDb();
  const now = new Date();

  const existing = await assertDailyTaskAccess(input.dailyTaskId, viewer);
  const plannedDate = input.plannedDate
    ? parseDateKey(input.plannedDate)
    : existing.plannedDate;

  // Moving to another day appends it to the end of that day's column.
  const sortOrder =
    plannedDate.getTime() === existing.plannedDate.getTime()
      ? existing.sortOrder
      : await getNextDailyTaskSortOrder(existing.ownerId, plannedDate);

  // Decoupled by design: never writes to the linked board task.
  await db
    .update(dailyTasks)
    .set({
      title: input.title,
      description: input.description ?? null,
      status: input.status,
      priority: input.priority,
      plannedDate,
      sortOrder,
      updatedAt: now,
    })
    .where(eq(dailyTasks.id, input.dailyTaskId));

  // Notify the admin who assigned this if the owner edited it.
  if (existing.createdById && existing.createdById !== existing.ownerId) {
    await createNotification(db, {
      recipientId: existing.createdById,
      actorId: viewer.id,
      type: "daily_task_user_edited",
      tone: "default",
      title: `"${input.title}" was edited`,
      body: `${viewer.name} edited a task you assigned for ${formatDateKey(plannedDate)}`,
      href: `/daily?date=${formatDateKey(plannedDate)}`,
      entityType: "daily_task",
      entityId: input.dailyTaskId,
    });
  }

  return {
    dailyTask: {
      id: input.dailyTaskId,
      plannedDate: formatDateKey(plannedDate),
    },
  };
}

export async function deleteDailyTask(
  viewer: Viewer,
  input: DeleteDailyTaskInput,
): Promise<{ dailyTaskId: string }> {
  const db = getDb();

  const existing = await assertDailyTaskAccess(input.dailyTaskId, viewer);
  // Deletes the planner row only; any linked board card survives (FK SET NULL).
  await db.delete(dailyTasks).where(eq(dailyTasks.id, input.dailyTaskId));

  // Notify the admin who assigned this if the owner deleted it.
  if (existing.createdById && existing.createdById !== existing.ownerId) {
    await createNotification(db, {
      recipientId: existing.createdById,
      actorId: viewer.id,
      type: "daily_task_user_deleted",
      tone: "warning",
      title: `"${existing.title}" was removed`,
      body: `${viewer.name} deleted a task you assigned for ${formatDateKey(existing.plannedDate)}`,
      href: `/daily?date=${formatDateKey(existing.plannedDate)}`,
      entityType: "daily_task",
      entityId: input.dailyTaskId,
    });
  }

  return { dailyTaskId: input.dailyTaskId };
}
