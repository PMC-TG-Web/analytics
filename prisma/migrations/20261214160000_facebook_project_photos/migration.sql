ALTER TABLE facebook_posts ADD COLUMN company_id TEXT, ADD COLUMN procore_project_id TEXT;
ALTER TABLE facebook_photos ADD COLUMN company_id TEXT, ADD COLUMN procore_project_id TEXT,
  ADD COLUMN source_image_id TEXT, ADD COLUMN photo_date TEXT;
CREATE INDEX facebook_photos_company_id_procore_project_id_created_at_id_idx
  ON facebook_photos(company_id, procore_project_id, created_at, id);
