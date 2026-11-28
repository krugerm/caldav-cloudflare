-- CardDAV: collection kind and lazy default address books. Adds columns only.
ALTER TABLE collections ADD COLUMN kind TEXT NOT NULL DEFAULT 'calendar';
ALTER TABLE users ADD COLUMN addressbook_provisioned INTEGER NOT NULL DEFAULT 0;
-- Dead properties of the address-book home (me-card among them), same JSON format as collections.dead_props.
ALTER TABLE users ADD COLUMN addressbook_home_props TEXT NOT NULL DEFAULT '{}';
