-- ============================================================================
-- PREFLIGHT for migration 1_hardening. READ-ONLY: runs inside a READ ONLY
-- transaction that is rolled back, so it cannot change anything.
--
--   psql "$DATABASE_URL" -f prisma/preflight/check_before_hardening.sql
--
-- Section A = BLOCKERS. Every count must be 0, otherwise the migration fails
--             (safely: it rolls back) until those rows are fixed by a human.
-- Section B = will be AUTO-FIXED by the migration (informational).
-- Section C = environment facts.
-- Also run (read-only) to confirm production matches the baseline schema:
--   npx prisma migrate diff --from-config-datasource \
--       --to-schema prisma/preflight/baseline.schema.prisma
--   → must print "This is an empty migration."
-- ============================================================================
BEGIN TRANSACTION READ ONLY;

\echo '== A. BLOCKERS (each must be 0) =='

SELECT 'A1 visit -> patient of another clinic' AS check, count(*) AS rows,
       string_agg(v.id, ', ') AS ids
FROM "Visit" v JOIN "Patient" p ON p.id = v."patientId"
WHERE p."organizationId" <> v."organizationId";

SELECT 'A2 prescription -> patient of another clinic' AS check, count(*) AS rows,
       string_agg(x.id, ', ') AS ids
FROM "Prescription" x JOIN "Patient" p ON p.id = x."patientId"
WHERE p."organizationId" <> x."organizationId";

SELECT 'A3 prescription -> visit of another clinic' AS check, count(*) AS rows,
       string_agg(x.id, ', ') AS ids
FROM "Prescription" x JOIN "Visit" v ON v.id = x."visitId"
WHERE v."organizationId" <> x."organizationId";

SELECT 'A4 invoice -> patient of another clinic' AS check, count(*) AS rows,
       string_agg(x.id, ', ') AS ids
FROM "Invoice" x JOIN "Patient" p ON p.id = x."patientId"
WHERE p."organizationId" <> x."organizationId";

SELECT 'A5 panchakarma -> patient of another clinic' AS check, count(*) AS rows,
       string_agg(x.id, ', ') AS ids
FROM "PanchakarmaTreatment" x JOIN "Patient" p ON p.id = x."patientId"
WHERE p."organizationId" <> x."organizationId";

SELECT 'A6 inventory ledger -> medicine of another clinic' AS check, count(*) AS rows,
       string_agg(x.id, ', ') AS ids
FROM "InventoryTransaction" x JOIN "Inventory" i ON i.id = x."inventoryId"
WHERE i."organizationId" <> x."organizationId";

\echo '== B. Will be auto-fixed by the migration (informational) =='

SELECT 'B1 visits whose doctor is not a member of the clinic (doctorId -> NULL, name kept)' AS check, count(*) AS rows
FROM "Visit" v
WHERE v."doctorId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "OrganizationMember" m WHERE m."userId" = v."doctorId" AND m."organizationId" = v."organizationId");

SELECT 'B2 branch-access rows for a clinic the user is not in (deleted)' AS check, count(*) AS rows
FROM "UserFacilityAccess" a JOIN "Facility" f ON f.id = a."facilityId"
WHERE NOT EXISTS (
  SELECT 1 FROM "OrganizationMember" m WHERE m."userId" = a."userId" AND m."organizationId" = f."organizationId");

SELECT 'B3 clinics with no branch (a "Main Clinic" branch is created)' AS check, count(*) AS rows
FROM "Organization" o WHERE NOT EXISTS (SELECT 1 FROM "Facility" f WHERE f."organizationId" = o.id);

SELECT 'B4 optional links into another clinic (set to NULL)' AS check,
  (SELECT count(*) FROM "Visit" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "Inventory" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "Prescription" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "PrescriptionItem" t JOIN "Prescription" p ON p.id = t."prescriptionId" JOIN "Inventory" i ON i.id = t."inventoryId" WHERE i."organizationId" <> p."organizationId")
+ (SELECT count(*) FROM "Invoice" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "Invoice" t JOIN "Prescription" p ON p.id = t."prescriptionId" WHERE p."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "Invoice" t JOIN "PanchakarmaTreatment" p ON p.id = t."panchakarmaId" WHERE p."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "FinancialTransaction" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "InventoryTransaction" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "PanchakarmaTreatment" t JOIN "Visit" v ON v.id = t."visitId" WHERE v."organizationId" <> t."organizationId")
+ (SELECT count(*) FROM "PanchakarmaTreatment" t JOIN "Facility" f ON f.id = t."facilityId" WHERE f."organizationId" <> t."organizationId")
  AS rows;

SELECT 'B5 invoice status values (normalised to Unpaid/Paid/Cancelled)' AS check, status, count(*) AS rows
FROM "Invoice" GROUP BY status ORDER BY status;

\echo '== B6. Legacy rows that break the new rules (kept as-is; fix before VALIDATE CONSTRAINT) =='

SELECT 'B6a medicines with negative stock' AS check, count(*) AS rows FROM "Inventory" WHERE "stockCount" < 0;
SELECT 'B6b visits with unknown status' AS check, count(*) AS rows FROM "Visit"
WHERE status NOT IN ('Scheduled', 'Waiting', 'In Consultation', 'Completed', 'Cancelled');
SELECT 'B6c finance entries with amount <= 0' AS check, count(*) AS rows FROM "FinancialTransaction" WHERE amount <= 0;

\echo '== C. Environment =='

SELECT 'C1 postgres version (need >= 11)' AS check, current_setting('server_version') AS value;
SELECT 'C2 app DB user is superuser? (matters only for future RLS)' AS check, rolsuper::text AS value
FROM pg_roles WHERE rolname = current_user;
SELECT 'C3 prisma migrations table already exists?' AS check,
       (to_regclass('public._prisma_migrations') IS NOT NULL)::text AS value;

ROLLBACK;
