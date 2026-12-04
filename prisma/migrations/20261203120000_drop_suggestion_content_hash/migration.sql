-- Drop the deprecated suggestion content hash, which nothing has written or read
-- since suggestions moved to Docs API threads matched by ID.
DROP INDEX "comments_doc_id_suggestion_content_hash_idx";

ALTER TABLE "comments" DROP COLUMN "suggestion_content_hash";
