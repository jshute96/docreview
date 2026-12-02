/**
 * Shared logic for adding a doc (used by both add and re-add routes).
 * Fetches Drive metadata, creates the doc record, syncs comments.
 * If deleteDocId is provided, deletes that doc first (for re-add).
 */

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getDriveClient,
  createDriveService,
  SUPPORTED_MIME_TYPES,
  invalidGrantResponse,
  driveUrlFor,
  getDriveErrorCode,
  isDriveErrorCode,
} from "@/lib/google-drive";
import { normalizeMimeType } from "@/lib/mime-types";
import { OfflineModeError } from "@/lib/offline";
import { syncComments } from "@/lib/sync-comments";
import { docWithCountsInclude, withCommentCounts, stripServerOnly } from "@/lib/doc-queries";
import { DocErrorCode } from "@/lib/doc-error-codes";
import { logError, logWarning } from "@/lib/log";
import { AccessState, DocRole, DocStatus } from "@prisma/client";

/** Fallback metadata used when Drive access is denied. */
export interface PermissionDeniedFallback {
  title: string;
  driveUrl: string;
  mimeType: string;
  role: DocRole;
  lastModifiedInDrive: Date | null;
  createdTimeInDrive: Date | null;
}

export interface AddDocParams {
  userId: string;
  userEmail?: string;
  googleDocId: string;
  labelIds: string[];
  isStarred?: boolean;
  notes?: string | null;
  status?: DocStatus;
  /** If set, delete this doc before creating (re-add, or replacing a denied row). */
  deleteDocId?: string;
  /** Metadata to use when Drive access fails. */
  fallback: PermissionDeniedFallback;
}

/** Validate that all labelIds belong to the given user. Returns an error response, or null if valid. */
export async function validateLabelOwnership(
  userId: string, labelIds: string[]
): Promise<NextResponse | null> {
  if (labelIds.length === 0) return null;
  const ownedLabels = await prisma.label.findMany({
    where: { labelId: { in: labelIds }, userId },
    select: { labelId: true },
  });
  if (ownedLabels.length !== labelIds.length) {
    return NextResponse.json({ error: "Invalid label" }, { status: 400 });
  }
  return null;
}

/** Validate common doc inputs for add/re-add. Returns an error response, or null if valid. */
export async function validateDocInputs(
  { userId, labelIds, status, isStarred }: {
    userId: string;
    labelIds: string[];
    status?: string;
    isStarred?: boolean;
  }
): Promise<NextResponse | null> {
  if (status !== undefined && status !== DocStatus.INBOX && status !== DocStatus.ARCHIVED) {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }
  if (isStarred !== undefined && typeof isStarred !== "boolean") {
    return NextResponse.json({ error: "Invalid isStarred" }, { status: 400 });
  }
  return validateLabelOwnership(userId, labelIds);
}

export async function addDoc(params: AddDocParams): Promise<NextResponse> {
  const {
    userId, userEmail, googleDocId, labelIds,
    isStarred, notes, status, deleteDocId, fallback,
  } = params;

  const validationError = await validateDocInputs({ userId, labelIds, status, isStarred });
  if (validationError) return validationError;

  // Try Drive API for fresh metadata
  let f;
  let driveAuth;
  let permissionDenied = false;
  try {
    driveAuth = await getDriveClient(userId);
    const drive = createDriveService(driveAuth);
    const res = await drive.files.get({
      fileId: googleDocId,
      fields: "name,mimeType,webViewLink,modifiedTime,createdTime,owners(me,displayName),trashed",
      supportsAllDrives: true,
    });
    f = res.data;
  } catch (err) {
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    // Only "gone or no access" justifies the placeholder record — any other
    // failure would persist a doc titled "Unknown title" with a wrong
    // accessState (see docs/access-states.md).
    const noAccess = isDriveErrorCode(err, 403) || isDriveErrorCode(err, 404) || err instanceof OfflineModeError;
    if (!noAccess) {
      logError(`[Drive] files.get ${googleDocId} failed while adding:`, err);
      return NextResponse.json({ error: DocErrorCode.LookupFailed }, { status: 502 });
    }
    if (!(err instanceof OfflineModeError)) {
      logWarning(`[Drive] No access to ${googleDocId} (code ${getDriveErrorCode(err) ?? "?"})`);
    }
    permissionDenied = true;
  }

  if (!permissionDenied) {
    if (f!.trashed) {
      return NextResponse.json({ error: DocErrorCode.Trashed }, { status: 400 });
    }
    if (!f!.mimeType || !SUPPORTED_MIME_TYPES.has(f!.mimeType)) {
      return NextResponse.json({ error: DocErrorCode.InvalidMimeType }, { status: 400 });
    }
  }

  const isOwner = !permissionDenied && (f!.owners?.some((o) => o.me === true) ?? false);

  const docData = permissionDenied
    ? {
        title: fallback.title,
        driveUrl: fallback.driveUrl,
        mimeType: fallback.mimeType,
        role: fallback.role,
        lastModifiedInDrive: fallback.lastModifiedInDrive,
        createdTimeInDrive: fallback.createdTimeInDrive,
        accessState: AccessState.DENIED,
      }
    : {
        title: f!.name ?? "",
        driveUrl: driveUrlFor(googleDocId, f!.webViewLink, f!.mimeType),
        mimeType: normalizeMimeType(f!.mimeType!),
        role: isOwner ? DocRole.AUTHOR : DocRole.REVIEWER,
        lastModifiedInDrive: f!.modifiedTime ? new Date(f!.modifiedTime) : null,
        createdTimeInDrive: f!.createdTime ? new Date(f!.createdTime) : null,
        accessState: AccessState.OK,
      };

  // Transactional: optionally delete old doc, then create new one
  const newDoc = await prisma.$transaction(async (tx) => {
    if (deleteDocId) {
      await tx.doc.delete({ where: { docId: deleteDocId } });
    }
    return await tx.doc.create({
      data: {
        userId,
        googleDocId,
        ...docData,
        lastCommentActivity: docData.createdTimeInDrive, // Initialize from creation time; comment sync will bump it up
        status: status ?? DocStatus.INBOX,
        notes: notes || null,
        isStarred: isStarred ?? false,
        labels: {
          create: labelIds.map((labelId: string) => ({ labelId })),
        },
      },
    });
  });

  if (!permissionDenied) {
    await syncComments(newDoc, driveAuth!, userEmail);
  }

  const result = await prisma.doc.findUnique({
    where: { docId: newDoc.docId },
    include: docWithCountsInclude,
  });

  return NextResponse.json(result ? stripServerOnly(withCommentCounts(result)) : result, { status: 201 });
}
