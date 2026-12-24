BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE members, mentorship_assignments, firm_shareholders IN SHARE ROW EXCLUSIVE MODE;

-- Keep the exact year, category (including internal hyphens), and padded sequence.
-- The unique constraint on members aborts the whole transaction on a collision.
CREATE FUNCTION pg_temp.slash_riqs_id(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(value, '^RIQS-([0-9]{4})-([A-Za-z0-9_-]+)-([0-9]+)$', 'RIQS/\1/\2/\3');
$$;

UPDATE members
SET membership_id = pg_temp.slash_riqs_id(membership_id)
WHERE membership_id <> pg_temp.slash_riqs_id(membership_id);

UPDATE firm_shareholders
SET riqs_membership_id = pg_temp.slash_riqs_id(riqs_membership_id)
WHERE riqs_membership_id <> pg_temp.slash_riqs_id(riqs_membership_id);

UPDATE mentorship_assignments
SET mentor_registration_number = pg_temp.slash_riqs_id(mentor_registration_number)
WHERE mentor_registration_number <> pg_temp.slash_riqs_id(mentor_registration_number);

-- Preserve option order, contacts, external registration numbers and empty arrays.
WITH preferences AS (
  SELECT a.id, jsonb_agg(
    CASE WHEN item->>'regNumber' <> pg_temp.slash_riqs_id(item->>'regNumber')
      THEN jsonb_set(item, '{regNumber}', to_jsonb(pg_temp.slash_riqs_id(item->>'regNumber')))
      ELSE item END ORDER BY pos
  ) AS updated
  FROM mentorship_assignments a
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(a.preferred_mentors) = 'array' THEN a.preferred_mentors ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS option(item, pos)
  GROUP BY a.id
)
UPDATE mentorship_assignments a SET preferred_mentors = p.updated
FROM preferences p WHERE p.id = a.id AND a.preferred_mentors IS DISTINCT FROM p.updated;

DROP FUNCTION pg_temp.slash_riqs_id(text);
COMMIT;
