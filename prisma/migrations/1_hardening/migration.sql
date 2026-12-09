-- ============================================================================
-- 1_hardening
-- Tenant isolation (composite FKs), roles/sessions, doctor scheduling, money as
-- DECIMAL, invoice numbering, audit log, idempotency, booking requests.
--
-- Written by hand (not only `prisma migrate diff`) so that EXISTING production
-- data is backfilled instead of the migration failing or losing data.
-- Run prisma/preflight/check_before_hardening.sql on production first.
-- Whole migration runs in one transaction: it either fully applies or not at all.
-- ============================================================================
BEGIN;

-- ── Enums ───────────────────────────────────────────────────────────────────
CREATE TYPE "MemberStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- ── Drop old single-column foreign keys (replaced by composite ones below) ──
ALTER TABLE "UserFacilityAccess" DROP CONSTRAINT "UserFacilityAccess_facilityId_fkey";
ALTER TABLE "Visit" DROP CONSTRAINT "Visit_doctorId_fkey";
ALTER TABLE "Visit" DROP CONSTRAINT "Visit_facilityId_fkey";
ALTER TABLE "Visit" DROP CONSTRAINT "Visit_patientId_fkey";
ALTER TABLE "ModernEMR" DROP CONSTRAINT "ModernEMR_visitId_fkey";
ALTER TABLE "AyurvedicEMR" DROP CONSTRAINT "AyurvedicEMR_visitId_fkey";
ALTER TABLE "Diagnosis" DROP CONSTRAINT "Diagnosis_visitId_fkey";
ALTER TABLE "Inventory" DROP CONSTRAINT "Inventory_facilityId_fkey";
ALTER TABLE "Prescription" DROP CONSTRAINT "Prescription_patientId_fkey";
ALTER TABLE "Prescription" DROP CONSTRAINT "Prescription_visitId_fkey";
ALTER TABLE "Prescription" DROP CONSTRAINT "Prescription_facilityId_fkey";
ALTER TABLE "PrescriptionItem" DROP CONSTRAINT "PrescriptionItem_prescriptionId_fkey";
ALTER TABLE "PrescriptionItem" DROP CONSTRAINT "PrescriptionItem_inventoryId_fkey";
ALTER TABLE "InvoiceItem" DROP CONSTRAINT "InvoiceItem_invoiceId_fkey";
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_facilityId_fkey";
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_patientId_fkey";
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_prescriptionId_fkey";
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_panchakarmaId_fkey";
ALTER TABLE "FinancialTransaction" DROP CONSTRAINT "FinancialTransaction_facilityId_fkey";
ALTER TABLE "InventoryTransaction" DROP CONSTRAINT "InventoryTransaction_facilityId_fkey";
ALTER TABLE "InventoryTransaction" DROP CONSTRAINT "InventoryTransaction_inventoryId_fkey";
ALTER TABLE "PanchakarmaTreatment" DROP CONSTRAINT "PanchakarmaTreatment_patientId_fkey";
ALTER TABLE "PanchakarmaTreatment" DROP CONSTRAINT "PanchakarmaTreatment_visitId_fkey";
ALTER TABLE "PanchakarmaTreatment" DROP CONSTRAINT "PanchakarmaTreatment_facilityId_fkey";
ALTER TABLE "PanchakarmaDay" DROP CONSTRAINT "PanchakarmaDay_treatmentId_fkey";

DROP INDEX "Visit_organizationId_doctor_idx";

-- ── Organization: public slug + timezone ────────────────────────────────────
ALTER TABLE "Organization" ADD COLUMN "slug" TEXT,
ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata';

UPDATE "Organization" SET "slug" =
  COALESCE(NULLIF(left(trim(both '-' from lower(regexp_replace("name", '[^a-zA-Z0-9]+', '-', 'g'))), 40), ''), 'clinic')
  || '-' || substr(replace("id", '-', ''), 1, 8);

-- de-duplicate (only possible if two clinics share a name AND an id prefix)
UPDATE "Organization" o SET "slug" = o."slug" || '-' || d.rn
FROM (SELECT "id", row_number() OVER (PARTITION BY "slug" ORDER BY "createdAt", "id") AS rn FROM "Organization") d
WHERE d."id" = o."id" AND d.rn > 1;

ALTER TABLE "Organization" ALTER COLUMN "slug" SET NOT NULL;

-- ── OrganizationMember: status, clinician flag, clinician profile ───────────
ALTER TABLE "OrganizationMember" ADD COLUMN "consultationFee" DECIMAL(12,2),
ADD COLUMN "isClinician" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "registrationNumber" TEXT,
ADD COLUMN "specialization" TEXT,
ADD COLUMN "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE';

-- Doctors are clinicians. Clinic owners signed up as ADMIN via the "doctor name"
-- form, so they are clinicians too (an admin can switch this off in Settings).
UPDATE "OrganizationMember" SET "isClinician" = true WHERE "role" IN ('DOCTOR', 'ADMIN');

-- ── UserFacilityAccess: carry organizationId ────────────────────────────────
ALTER TABLE "UserFacilityAccess" ADD COLUMN "organizationId" TEXT;

UPDATE "UserFacilityAccess" a SET "organizationId" = f."organizationId"
FROM "Facility" f WHERE f."id" = a."facilityId";

-- Access rows for a branch of a clinic the user is not a member of could only be
-- created through the old /facilities/switch bug. They grant nothing legitimate.
DELETE FROM "UserFacilityAccess" a
WHERE NOT EXISTS (
  SELECT 1 FROM "OrganizationMember" m
  WHERE m."userId" = a."userId" AND m."organizationId" = a."organizationId"
);

-- Every clinic needs at least one branch to book appointments.
WITH new_fac AS (
  INSERT INTO "Facility" ("id", "organizationId", "name", "type", "createdAt", "updatedAt")
  SELECT md5(random()::text || clock_timestamp()::text || o."id")::uuid::text, o."id", 'Main Clinic', 'CLINIC', now(), now()
  FROM "Organization" o
  WHERE NOT EXISTS (SELECT 1 FROM "Facility" f WHERE f."organizationId" = o."id")
  RETURNING "id", "organizationId"
)
INSERT INTO "UserFacilityAccess" ("userId", "facilityId", "organizationId", "isPrimary", "createdAt")
SELECT m."userId", nf."id", nf."organizationId", false, now()
FROM new_fac nf JOIN "OrganizationMember" m ON m."organizationId" = nf."organizationId"
ON CONFLICT DO NOTHING;

ALTER TABLE "UserFacilityAccess" ALTER COLUMN "organizationId" SET NOT NULL;

-- ── Child tables: carry organizationId (backfilled from the parent row) ─────
ALTER TABLE "ModernEMR" ADD COLUMN "organizationId" TEXT;
UPDATE "ModernEMR" t SET "organizationId" = v."organizationId" FROM "Visit" v WHERE v."id" = t."visitId";
ALTER TABLE "ModernEMR" ALTER COLUMN "organizationId" SET NOT NULL;

ALTER TABLE "AyurvedicEMR" ADD COLUMN "organizationId" TEXT;
UPDATE "AyurvedicEMR" t SET "organizationId" = v."organizationId" FROM "Visit" v WHERE v."id" = t."visitId";
ALTER TABLE "AyurvedicEMR" ALTER COLUMN "organizationId" SET NOT NULL;

ALTER TABLE "Diagnosis" ADD COLUMN "organizationId" TEXT;
UPDATE "Diagnosis" t SET "organizationId" = v."organizationId" FROM "Visit" v WHERE v."id" = t."visitId";
ALTER TABLE "Diagnosis" ALTER COLUMN "organizationId" SET NOT NULL;

ALTER TABLE "PrescriptionItem" ADD COLUMN "organizationId" TEXT;
UPDATE "PrescriptionItem" t SET "organizationId" = p."organizationId" FROM "Prescription" p WHERE p."id" = t."prescriptionId";
ALTER TABLE "PrescriptionItem" ALTER COLUMN "organizationId" SET NOT NULL;

ALTER TABLE "InvoiceItem" ADD COLUMN "organizationId" TEXT;
UPDATE "InvoiceItem" t SET "organizationId" = i."organizationId" FROM "Invoice" i WHERE i."id" = t."invoiceId";
ALTER TABLE "InvoiceItem" ALTER COLUMN "organizationId" SET NOT NULL;

ALTER TABLE "PanchakarmaDay" ADD COLUMN "organizationId" TEXT;
UPDATE "PanchakarmaDay" t SET "organizationId" = p."organizationId" FROM "PanchakarmaTreatment" p WHERE p."id" = t."treatmentId";
ALTER TABLE "PanchakarmaDay" ALTER COLUMN "organizationId" SET NOT NULL;

-- ── Clean OPTIONAL links that point into another clinic (only possible via the
--    old bugs). They are set to NULL; the main record is kept.
--    REQUIRED links (e.g. Visit → Patient) are NOT touched: if any point into
--    another clinic the FK below fails and the whole migration rolls back.
--    The preflight script lists those rows.
UPDATE "Visit" t SET "doctorId" = NULL
WHERE t."doctorId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "OrganizationMember" m WHERE m."userId" = t."doctorId" AND m."organizationId" = t."organizationId");

UPDATE "Visit" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "Inventory" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "Prescription" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "PrescriptionItem" t SET "inventoryId" = NULL
WHERE t."inventoryId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Inventory" i WHERE i."id" = t."inventoryId" AND i."organizationId" = t."organizationId");

UPDATE "Invoice" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "Invoice" t SET "prescriptionId" = NULL
WHERE t."prescriptionId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Prescription" p WHERE p."id" = t."prescriptionId" AND p."organizationId" = t."organizationId");

UPDATE "Invoice" t SET "panchakarmaId" = NULL
WHERE t."panchakarmaId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "PanchakarmaTreatment" p WHERE p."id" = t."panchakarmaId" AND p."organizationId" = t."organizationId");

UPDATE "FinancialTransaction" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "InventoryTransaction" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

UPDATE "PanchakarmaTreatment" t SET "visitId" = NULL
WHERE t."visitId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Visit" v WHERE v."id" = t."visitId" AND v."organizationId" = t."organizationId");

UPDATE "PanchakarmaTreatment" t SET "facilityId" = NULL
WHERE t."facilityId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "Facility" f WHERE f."id" = t."facilityId" AND f."organizationId" = t."organizationId");

-- ── Money: DOUBLE PRECISION → DECIMAL(12,2) (rounded to paise) ──────────────
ALTER TABLE "Inventory" ALTER COLUMN "price" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "PrescriptionItem" ALTER COLUMN "unitPrice" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "discount" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "totalPrice" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "InvoiceItem" ALTER COLUMN "unitPrice" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "discount" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "totalPrice" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "FinancialTransaction" ADD COLUMN "createdById" TEXT,
ADD COLUMN "invoiceId" TEXT,
ALTER COLUMN "amount" SET DATA TYPE DECIMAL(12,2);

-- ── Prescription: who/when dispensed ────────────────────────────────────────
ALTER TABLE "Prescription" ADD COLUMN "dispensedAt" TIMESTAMP(3),
ADD COLUMN "dispensedById" TEXT;

UPDATE "Prescription" SET "dispensedAt" = "updatedAt" WHERE "status" = 'Dispensed' AND "dispensedAt" IS NULL;

-- ── Invoice: number, paidAt, money types, one status vocabulary ─────────────
ALTER TABLE "Invoice" ADD COLUMN "invoiceNumber" TEXT,
ADD COLUMN "paidAt" TIMESTAMP(3),
ALTER COLUMN "subTotal" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "discount" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "totalAmount" SET DATA TYPE DECIMAL(12,2),
ALTER COLUMN "status" SET DEFAULT 'Unpaid';

-- The old code used both 'PENDING' (schema default) and 'Unpaid' (service).
UPDATE "Invoice" SET "status" = 'Unpaid' WHERE upper("status") IN ('PENDING', 'UNPAID');
UPDATE "Invoice" SET "status" = 'Paid' WHERE upper("status") = 'PAID';
UPDATE "Invoice" SET "status" = 'Cancelled' WHERE upper("status") IN ('CANCELLED', 'CANCELED');
UPDATE "Invoice" SET "paidAt" = "updatedAt" WHERE "status" = 'Paid' AND "paidAt" IS NULL;

-- Old invoices had no number; give them a clearly-marked legacy sequence.
UPDATE "Invoice" i SET "invoiceNumber" = 'LEGACY/' || lpad(r.rn::text, 6, '0')
FROM (SELECT "id", row_number() OVER (PARTITION BY "organizationId" ORDER BY "createdAt", "id") AS rn FROM "Invoice") r
WHERE r."id" = i."id" AND i."invoiceNumber" IS NULL;

-- ── New tables ──────────────────────────────────────────────────────────────
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoiceSequence" (
    "organizationId" TEXT NOT NULL,
    "fiscalYear" TEXT NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "InvoiceSequence_pkey" PRIMARY KEY ("organizationId","fiscalYear")
);

CREATE TABLE "DoctorSchedule" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "facilityId" TEXT NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DoctorSchedule_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DoctorLeave" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DoctorLeave_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "userId" TEXT,
    "facilityId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "changes" JSONB,
    "metadata" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "IdempotencyKey" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "statusCode" INTEGER,
    "responseBody" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotencyKey_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BookingRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "facilityId" TEXT,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "preferredDate" TEXT,
    "preferredTime" TEXT,
    "message" TEXT,
    "status" TEXT NOT NULL DEFAULT 'New',
    "visitId" TEXT,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingRequest_pkey" PRIMARY KEY ("id")
);

-- ── Indexes ─────────────────────────────────────────────────────────────────
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_organizationId_idx" ON "Session"("organizationId");
CREATE INDEX "DoctorSchedule_organizationId_userId_facilityId_dayOfWeek_idx" ON "DoctorSchedule"("organizationId", "userId", "facilityId", "dayOfWeek");
CREATE INDEX "DoctorLeave_organizationId_userId_startAt_idx" ON "DoctorLeave"("organizationId", "userId", "startAt");
CREATE INDEX "AuditLog_organizationId_createdAt_idx" ON "AuditLog"("organizationId", "createdAt");
CREATE INDEX "AuditLog_organizationId_entityType_entityId_idx" ON "AuditLog"("organizationId", "entityType", "entityId");
CREATE UNIQUE INDEX "IdempotencyKey_organizationId_key_key" ON "IdempotencyKey"("organizationId", "key");
CREATE UNIQUE INDEX "BookingRequest_visitId_key" ON "BookingRequest"("visitId");
CREATE INDEX "BookingRequest_organizationId_status_createdAt_idx" ON "BookingRequest"("organizationId", "status", "createdAt");
CREATE UNIQUE INDEX "BookingRequest_visitId_organizationId_key" ON "BookingRequest"("visitId", "organizationId");
CREATE UNIQUE INDEX "Organization_slug_key" ON "Organization"("slug");
CREATE INDEX "Facility_organizationId_idx" ON "Facility"("organizationId");
CREATE UNIQUE INDEX "Facility_id_organizationId_key" ON "Facility"("id", "organizationId");
CREATE INDEX "UserFacilityAccess_organizationId_idx" ON "UserFacilityAccess"("organizationId");
CREATE INDEX "OrganizationMember_organizationId_role_idx" ON "OrganizationMember"("organizationId", "role");
CREATE UNIQUE INDEX "Patient_id_organizationId_key" ON "Patient"("id", "organizationId");
CREATE INDEX "Visit_organizationId_doctorId_date_idx" ON "Visit"("organizationId", "doctorId", "date");
CREATE INDEX "Visit_organizationId_facilityId_date_idx" ON "Visit"("organizationId", "facilityId", "date");
CREATE UNIQUE INDEX "Visit_id_organizationId_key" ON "Visit"("id", "organizationId");
CREATE UNIQUE INDEX "ModernEMR_visitId_organizationId_key" ON "ModernEMR"("visitId", "organizationId");
CREATE UNIQUE INDEX "AyurvedicEMR_visitId_organizationId_key" ON "AyurvedicEMR"("visitId", "organizationId");
CREATE UNIQUE INDEX "Diagnosis_visitId_organizationId_key" ON "Diagnosis"("visitId", "organizationId");
CREATE INDEX "Inventory_organizationId_name_idx" ON "Inventory"("organizationId", "name");
CREATE UNIQUE INDEX "Inventory_id_organizationId_key" ON "Inventory"("id", "organizationId");
CREATE UNIQUE INDEX "Prescription_id_organizationId_key" ON "Prescription"("id", "organizationId");
CREATE UNIQUE INDEX "Prescription_visitId_organizationId_key" ON "Prescription"("visitId", "organizationId");
CREATE INDEX "PrescriptionItem_prescriptionId_idx" ON "PrescriptionItem"("prescriptionId");
CREATE INDEX "InvoiceItem_invoiceId_idx" ON "InvoiceItem"("invoiceId");
CREATE UNIQUE INDEX "Invoice_id_organizationId_key" ON "Invoice"("id", "organizationId");
CREATE UNIQUE INDEX "Invoice_organizationId_invoiceNumber_key" ON "Invoice"("organizationId", "invoiceNumber");
CREATE UNIQUE INDEX "Invoice_prescriptionId_organizationId_key" ON "Invoice"("prescriptionId", "organizationId");
CREATE UNIQUE INDEX "Invoice_panchakarmaId_organizationId_key" ON "Invoice"("panchakarmaId", "organizationId");
CREATE INDEX "FinancialTransaction_organizationId_date_idx" ON "FinancialTransaction"("organizationId", "date");
CREATE INDEX "InventoryTransaction_organizationId_inventoryId_idx" ON "InventoryTransaction"("organizationId", "inventoryId");
CREATE INDEX "PanchakarmaTreatment_organizationId_status_idx" ON "PanchakarmaTreatment"("organizationId", "status");
CREATE UNIQUE INDEX "PanchakarmaTreatment_id_organizationId_key" ON "PanchakarmaTreatment"("id", "organizationId");
CREATE INDEX "PanchakarmaDay_treatmentId_idx" ON "PanchakarmaDay"("treatmentId");

-- ── Composite foreign keys (the database now refuses cross-clinic links) ────
ALTER TABLE "UserFacilityAccess" ADD CONSTRAINT "UserFacilityAccess_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "OrganizationMember"("userId", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserFacilityAccess" ADD CONSTRAINT "UserFacilityAccess_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "OrganizationMember"("userId", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_patientId_organizationId_fkey" FOREIGN KEY ("patientId", "organizationId") REFERENCES "Patient"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_doctorId_organizationId_fkey" FOREIGN KEY ("doctorId", "organizationId") REFERENCES "OrganizationMember"("userId", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "ModernEMR" ADD CONSTRAINT "ModernEMR_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AyurvedicEMR" ADD CONSTRAINT "AyurvedicEMR_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Diagnosis" ADD CONSTRAINT "Diagnosis_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Inventory" ADD CONSTRAINT "Inventory_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Prescription" ADD CONSTRAINT "Prescription_patientId_organizationId_fkey" FOREIGN KEY ("patientId", "organizationId") REFERENCES "Patient"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Prescription" ADD CONSTRAINT "Prescription_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Prescription" ADD CONSTRAINT "Prescription_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "PrescriptionItem" ADD CONSTRAINT "PrescriptionItem_prescriptionId_organizationId_fkey" FOREIGN KEY ("prescriptionId", "organizationId") REFERENCES "Prescription"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrescriptionItem" ADD CONSTRAINT "PrescriptionItem_inventoryId_organizationId_fkey" FOREIGN KEY ("inventoryId", "organizationId") REFERENCES "Inventory"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_invoiceId_organizationId_fkey" FOREIGN KEY ("invoiceId", "organizationId") REFERENCES "Invoice"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_patientId_organizationId_fkey" FOREIGN KEY ("patientId", "organizationId") REFERENCES "Patient"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_prescriptionId_organizationId_fkey" FOREIGN KEY ("prescriptionId", "organizationId") REFERENCES "Prescription"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_panchakarmaId_organizationId_fkey" FOREIGN KEY ("panchakarmaId", "organizationId") REFERENCES "PanchakarmaTreatment"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InvoiceSequence" ADD CONSTRAINT "InvoiceSequence_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InventoryTransaction" ADD CONSTRAINT "InventoryTransaction_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "InventoryTransaction" ADD CONSTRAINT "InventoryTransaction_inventoryId_organizationId_fkey" FOREIGN KEY ("inventoryId", "organizationId") REFERENCES "Inventory"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_patientId_organizationId_fkey" FOREIGN KEY ("patientId", "organizationId") REFERENCES "Patient"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "PanchakarmaDay" ADD CONSTRAINT "PanchakarmaDay_treatmentId_organizationId_fkey" FOREIGN KEY ("treatmentId", "organizationId") REFERENCES "PanchakarmaTreatment"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DoctorSchedule" ADD CONSTRAINT "DoctorSchedule_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "OrganizationMember"("userId", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DoctorSchedule" ADD CONSTRAINT "DoctorSchedule_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DoctorLeave" ADD CONSTRAINT "DoctorLeave_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "OrganizationMember"("userId", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "IdempotencyKey" ADD CONSTRAINT "IdempotencyKey_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- ── Business rules enforced by the database ─────────────────────────────────
-- NOT VALID = enforced for every new/updated row, existing legacy rows are not
-- re-checked (so the migration cannot fail on old data). Run
-- `ALTER TABLE ... VALIDATE CONSTRAINT ...` later once old data is clean.
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_status_check" CHECK ("status" IN ('Scheduled', 'Waiting', 'In Consultation', 'Completed', 'Cancelled')) NOT VALID;
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_duration_check" CHECK ("duration" > 0 AND "duration" <= 720) NOT VALID;
ALTER TABLE "Prescription" ADD CONSTRAINT "Prescription_status_check" CHECK ("status" IN ('Pending', 'Dispensed')) NOT VALID;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_status_check" CHECK ("status" IN ('Unpaid', 'Paid', 'Cancelled')) NOT VALID;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_amounts_check" CHECK ("subTotal" >= 0 AND "discount" >= 0 AND "totalAmount" >= 0) NOT VALID;
ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_amounts_check" CHECK ("quantity" > 0 AND "unitPrice" >= 0 AND "discount" >= 0 AND "totalPrice" >= 0) NOT VALID;
ALTER TABLE "Inventory" ADD CONSTRAINT "Inventory_stock_nonnegative_check" CHECK ("stockCount" >= 0) NOT VALID;
ALTER TABLE "Inventory" ADD CONSTRAINT "Inventory_price_nonnegative_check" CHECK ("price" >= 0) NOT VALID;
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_type_check" CHECK ("type" IN ('INCOME', 'EXPENSE')) NOT VALID;
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_amount_check" CHECK ("amount" > 0) NOT VALID;
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_status_check" CHECK ("status" IN ('Active', 'Completed', 'Cancelled')) NOT VALID;
ALTER TABLE "PanchakarmaDay" ADD CONSTRAINT "PanchakarmaDay_status_check" CHECK ("status" IN ('Pending', 'Completed', 'Missed')) NOT VALID;
ALTER TABLE "DoctorSchedule" ADD CONSTRAINT "DoctorSchedule_time_check" CHECK ("dayOfWeek" BETWEEN 0 AND 6 AND "startMinute" >= 0 AND "endMinute" <= 1440 AND "startMinute" < "endMinute");
ALTER TABLE "DoctorLeave" ADD CONSTRAINT "DoctorLeave_range_check" CHECK ("endAt" > "startAt");
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_status_check" CHECK ("status" IN ('New', 'Converted', 'Dismissed'));

-- ── Audit log is append-only ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION vaidya_audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only (% blocked)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditLog_append_only"
BEFORE UPDATE OR DELETE ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION vaidya_audit_log_immutable();

COMMIT;
