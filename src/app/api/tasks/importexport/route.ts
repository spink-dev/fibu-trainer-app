import { NextResponse } from "next/server";
import { z } from "zod";
import clientPromise from "@/lib/db";
import { auth } from "@/auth";

const VALID_TASK_TYPES = ["booking", "drag-drop", "multiple-choice", "text"] as const;
const MAX_IMPORT_TASKS = 100;
const MAX_TEXT_LENGTH = 2_000;

const boundedText = z.string().max(MAX_TEXT_LENGTH);
const boundedNumber = z.number().finite().min(-1_000_000_000).max(1_000_000_000);
const taskMetadataShape = {
    _id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    tags: z.array(z.string().min(1).max(100)).max(20),
    isPublic: z.boolean().optional(),
    createdBy: z.string().max(320).optional(),
    createdAt: z.string().max(64).optional(),
};

const taskSchema = z
    .discriminatedUnion("type", [
        z
            .object({
                ...taskMetadataShape,
                type: z.literal("booking"),
                content: z
                    .object({
                        scenario: boundedText,
                        bookings: z
                            .array(
                                z
                                    .object({
                                        soll: boundedText,
                                        haben: boundedText,
                                        betrag: boundedNumber,
                                    })
                                    .strict()
                            )
                            .min(1)
                            .max(4),
                    })
                    .strict(),
            })
            .strict(),
        z
            .object({
                ...taskMetadataShape,
                type: z.literal("drag-drop"),
                content: z
                    .object({
                        account: boundedText,
                        scenario: boundedText,
                        initialSide: z.enum(["soll", "haben"]),
                        anfangsbestand: boundedNumber,
                        soll: z.array(z.string().max(200)).max(6),
                        haben: z.array(z.string().max(200)).max(6),
                        saldo: boundedNumber,
                    })
                    .strict(),
            })
            .strict(),
        z
            .object({
                ...taskMetadataShape,
                type: z.literal("multiple-choice"),
                content: z
                    .object({
                        question: boundedText,
                        options: z.array(z.string().max(500)).min(2).max(4),
                        correctAnswer: z.number().int().min(0).max(3),
                    })
                    .strict(),
            })
            .strict(),
        z
            .object({
                ...taskMetadataShape,
                type: z.literal("text"),
                content: z
                    .object({
                        text: boundedText,
                        answers: z.array(z.string().max(500)).max(20),
                    })
                    .strict(),
            })
            .strict(),
    ])
    .superRefine((task, context) => {
        if (
            task.type === "multiple-choice" &&
            task.content.correctAnswer >= task.content.options.length
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["content", "correctAnswer"],
                message: "Correct answer must reference an option.",
            });
        }

        if (
            task.type === "drag-drop" &&
            task.content.soll.length + task.content.haben.length === 0
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["content"],
                message: "At least one debit or credit entry is required.",
            });
        }
    });

const importSchema = z.array(taskSchema).min(1).max(MAX_IMPORT_TASKS);

function isValidTaskType(value: string): value is (typeof VALID_TASK_TYPES)[number] {
    return VALID_TASK_TYPES.some((type) => type === value);
}

export async function GET(request: Request) {
    const session = await auth();
    if (!session || !session.user?.email) {
        return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    try {
        const { searchParams } = new URL(request.url);
        const taskType = searchParams.get("type");
        if (taskType && !isValidTaskType(taskType)) {
            return NextResponse.json({ message: "Invalid task type" }, { status: 400 });
        }

        const visibilityFilter =
            session.user.role === "admin"
                ? {}
                : { $or: [{ isPublic: true }, { createdBy: session.user.email }] };
        const query = taskType ? { ...visibilityFilter, type: taskType } : visibilityFilter;

        const client = await clientPromise;
        const db = client.db();
        const tasks = await db.collection("tasks").find(query).toArray();
        const json = JSON.stringify(tasks);
        return new NextResponse(json, {
            status: 200,
            headers: {
                "Content-Type": "application/json",
                "Content-Disposition": "attachment; filename=tasks.json",
            },
        });
    } catch (error) {
        console.error("Error exporting tasks:", error);
        return NextResponse.json({ message: "Internal server error" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await auth();
    if (!session || !session.user?.email) {
        return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }
    if (session.user.role !== "admin") {
        return NextResponse.json({ message: "Forbidden" }, { status: 403 });
    }

    try {
        const body: unknown = await request.json();
        const parsedBody = importSchema.safeParse(body);
        if (!parsedBody.success) {
            return NextResponse.json({ message: "Invalid task import payload" }, { status: 400 });
        }

        const uniqueTasks = Array.from(
            new Map(
                parsedBody.data.map((task, index) => [task._id ?? `new-${index}`, task])
            ).values()
        );

        const client = await clientPromise;
        const db = client.db();

        const maxTasks = uniqueTasks.length;
        const counter = await db
            .collection<{ _id: string; seq: number }>("counters")
            .findOneAndUpdate(
                { _id: "taskId" },
                { $inc: { seq: maxTasks } },
                { upsert: true, returnDocument: "after" }
            );
        const startId = (counter?.seq ?? maxTasks) - maxTasks + 1;
        const userEmail = session.user.email;
        const createdAt = new Date().toISOString();

        const tasksToInsert = uniqueTasks.map((task, index) => {
            const isPublic = task.isPublic ?? false;
            return {
                _id: startId + index,
                type: task.type,
                content: task.content,
                tags: task.tags,
                isPublic,
                createdBy: isPublic ? "N/A" : userEmail,
                createdAt,
            };
        });

        const taskIds = tasksToInsert.map((task) => task._id);
        const existingTasks = await db
            .collection("tasks")
            .find({ _id: { $in: taskIds } })
            .project({ _id: 1 })
            .toArray();
        const existingIds = new Set(existingTasks.map((task: any) => task._id));

        const newTasks = tasksToInsert.filter((task) => !existingIds.has(task._id));
        if (newTasks.length === 0) {
            return NextResponse.json({ message: "Keine neuen Tasks zum Importieren." }, { status: 200 });
        }

        const result = await db.collection("tasks").insertMany(newTasks);
        return NextResponse.json(
            {
                message: "Import erfolgreich",
                insertedCount: result.insertedCount,
                tasks: newTasks,
            },
            { status: 201 }
        );
    } catch (error) {
        console.error("Error importing tasks:", error);
        return NextResponse.json({ message: "Internal server error" }, { status: 500 });
    }
}
