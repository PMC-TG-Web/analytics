CREATE TABLE "facebook_photos" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  image BYTEA NOT NULL,
  thumbnail BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "facebook_photos_created_at_id_idx" ON "facebook_photos"(created_at, id);

CREATE TABLE "facebook_posts" (
  id UUID PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 1,
  day VARCHAR(10) NOT NULL,
  topic TEXT NOT NULL,
  angle TEXT NOT NULL,
  notes TEXT NOT NULL,
  caption TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Draft', 'Ready', 'Posted')),
  photo_ids TEXT[] NOT NULL
);
CREATE INDEX "facebook_posts_day_idx" ON "facebook_posts"(day);

UPDATE "User"
SET permissions = array_append(permissions, 'page:/facebook-posts'), "updatedAt" = CURRENT_TIMESTAMP
WHERE lower(email) = 'jane@pmcdecor.com' AND "isActive"
  AND NOT ('page:/facebook-posts' = ANY(permissions));
