-- Patient IDs: <branch code>-<year registered>-<number>, e.g. MAI-2026-0001.
-- The number restarts every year for each branch code. IDs never change and are never reused.

-- 1. A short code per branch, unique in the clinic: the first three letters of its name
--    ("Main Clinic" → MAI); a second branch with the same letters gets MA2, MA3, …
ALTER TABLE "Facility" ADD COLUMN "code" TEXT;

DO $$
DECLARE
  f RECORD;
  base TEXT;
  cand TEXT;
  n INT;
BEGIN
  FOR f IN SELECT "id", "organizationId", "name" FROM "Facility" ORDER BY "organizationId", "createdAt", "id" LOOP
    base := upper(regexp_replace(f."name", '[^A-Za-z]', '', 'g'));
    IF base = '' THEN base := 'BRN'; END IF;
    base := rpad(left(base, 3), 3, 'X');
    cand := base;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM "Facility" WHERE "organizationId" = f."organizationId" AND "code" = cand) LOOP
      n := n + 1;
      cand := left(base, 2) || n::text;
    END LOOP;
    UPDATE "Facility" SET "code" = cand WHERE "id" = f."id";
  END LOOP;
END $$;

ALTER TABLE "Facility" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "Facility_organizationId_code_key" ON "Facility"("organizationId", "code");

-- 2. Existing patients: registered at the branch of their first visit (else the clinic's first branch),
--    in the year they were added (clinic timezone), numbered oldest first.
ALTER TABLE "Patient" ADD COLUMN "patientCode" TEXT;
ALTER TABLE "Patient" ADD COLUMN "registeredFacilityId" TEXT;

UPDATE "Patient" p
SET "registeredFacilityId" = COALESCE(
  (SELECT v."facilityId" FROM "Visit" v
     WHERE v."patientId" = p."id" AND v."organizationId" = p."organizationId" AND v."facilityId" IS NOT NULL
     ORDER BY v."date", v."createdAt", v."id" LIMIT 1),
  (SELECT f."id" FROM "Facility" f WHERE f."organizationId" = p."organizationId" ORDER BY f."createdAt", f."id" LIMIT 1)
);

WITH base AS (
  SELECT p."id", p."organizationId", p."createdAt",
         COALESCE(f."code", 'PAT') AS prefix,
         EXTRACT(YEAR FROM (p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE o."timezone")::int AS yr
  FROM "Patient" p
  JOIN "Organization" o ON o."id" = p."organizationId"
  LEFT JOIN "Facility" f ON f."id" = p."registeredFacilityId"
), numbered AS (
  SELECT "id", prefix, yr,
         row_number() OVER (PARTITION BY "organizationId", prefix, yr ORDER BY "createdAt", "id") AS n
  FROM base
)
UPDATE "Patient" p
SET "patientCode" = numbered.prefix || '-' || numbered.yr::text || '-' ||
    CASE WHEN numbered.n < 10000 THEN lpad(numbered.n::text, 4, '0') ELSE numbered.n::text END
FROM numbered
WHERE numbered."id" = p."id";

ALTER TABLE "Patient" ALTER COLUMN "patientCode" SET NOT NULL;
CREATE UNIQUE INDEX "Patient_organizationId_patientCode_key" ON "Patient"("organizationId", "patientCode");
ALTER TABLE "Patient" ADD CONSTRAINT "Patient_registeredFacilityId_organizationId_fkey"
  FOREIGN KEY ("registeredFacilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- 3. The counters continue from the numbers handed out above.
CREATE TABLE "PatientCodeSequence" (
    "organizationId" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PatientCodeSequence_pkey" PRIMARY KEY ("organizationId","prefix","year")
);

ALTER TABLE "PatientCodeSequence" ADD CONSTRAINT "PatientCodeSequence_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "PatientCodeSequence" ("organizationId", "prefix", "year", "lastNumber")
SELECT "organizationId", split_part("patientCode", '-', 1), split_part("patientCode", '-', 2)::int, max(split_part("patientCode", '-', 3)::int)
FROM "Patient"
GROUP BY 1, 2, 3;
