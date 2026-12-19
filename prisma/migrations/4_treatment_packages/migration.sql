-- Treatment packages (e.g. "7-day Detox") with a price and a plan per day; treatments get a
-- Planned status, a price, who ticked each day; online requests collect age and gender.
-- Everything is additive except: Invoice.panchakarmaId is no longer unique (a cancelled bill
-- can be replaced) and existing day notes move to the new "plan" column (they were plans).
BEGIN;

-- DropIndex
DROP INDEX "Invoice_panchakarmaId_key";

-- DropIndex
DROP INDEX "Invoice_panchakarmaId_organizationId_key";

-- AlterTable
ALTER TABLE "BookingRequest" ADD COLUMN     "age" INTEGER,
ADD COLUMN     "gender" TEXT;

-- AlterTable
ALTER TABLE "PanchakarmaDay" ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "completedBy" TEXT,
ADD COLUMN     "completedById" TEXT,
ADD COLUMN     "plan" TEXT;

-- AlterTable
ALTER TABLE "PanchakarmaTreatment" ADD COLUMN     "packageId" TEXT,
ADD COLUMN     "price" DECIMAL(12,2),
ADD COLUMN     "startedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TreatmentPackage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "totalDays" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TreatmentPackage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreatmentPackageDay" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "dayNumber" INTEGER NOT NULL,
    "plan" TEXT NOT NULL,

    CONSTRAINT "TreatmentPackageDay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TreatmentPackage_organizationId_active_idx" ON "TreatmentPackage"("organizationId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "TreatmentPackage_id_organizationId_key" ON "TreatmentPackage"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "TreatmentPackageDay_packageId_dayNumber_key" ON "TreatmentPackageDay"("packageId", "dayNumber");

-- CreateIndex
CREATE INDEX "Invoice_organizationId_panchakarmaId_idx" ON "Invoice"("organizationId", "panchakarmaId");

-- CreateIndex
CREATE UNIQUE INDEX "PanchakarmaDay_treatmentId_dayNumber_key" ON "PanchakarmaDay"("treatmentId", "dayNumber");

-- CreateIndex
CREATE INDEX "PanchakarmaTreatment_organizationId_patientId_idx" ON "PanchakarmaTreatment"("organizationId", "patientId");

-- AddForeignKey
ALTER TABLE "TreatmentPackage" ADD CONSTRAINT "TreatmentPackage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreatmentPackageDay" ADD CONSTRAINT "TreatmentPackageDay_packageId_organizationId_fkey" FOREIGN KEY ("packageId", "organizationId") REFERENCES "TreatmentPackage"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_packageId_organizationId_fkey" FOREIGN KEY ("packageId", "organizationId") REFERENCES "TreatmentPackage"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;


-- Existing day notes were written as the plan for the day when the treatment was created.
UPDATE "PanchakarmaDay" SET "plan" = "notes", "notes" = NULL WHERE "notes" IS NOT NULL AND btrim("notes") <> '';
UPDATE "PanchakarmaDay" SET "notes" = NULL WHERE "notes" IS NOT NULL AND btrim("notes") = '';
-- Days ticked before this release: best known completion time is their last update.
UPDATE "PanchakarmaDay" SET "completedAt" = "updatedAt" WHERE "status" = 'Completed' AND "completedAt" IS NULL;
-- Treatments created before this release are already running.
UPDATE "PanchakarmaTreatment" SET "startedAt" = "createdAt" WHERE "status" <> 'Cancelled' AND "startedAt" IS NULL;

-- Guard rails the app also enforces (Prisma cannot express CHECK constraints).
ALTER TABLE "PanchakarmaTreatment" DROP CONSTRAINT "PanchakarmaTreatment_status_check";
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_status_check" CHECK ("status" IN ('Planned', 'Active', 'Completed', 'Cancelled'));
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_price_check" CHECK ("price" IS NULL OR "price" >= 0);
ALTER TABLE "PanchakarmaTreatment" ADD CONSTRAINT "PanchakarmaTreatment_days_check" CHECK ("totalDays" BETWEEN 1 AND 90) NOT VALID;
ALTER TABLE "TreatmentPackage" ADD CONSTRAINT "TreatmentPackage_values_check" CHECK ("totalDays" BETWEEN 1 AND 90 AND "price" >= 0);
ALTER TABLE "TreatmentPackageDay" ADD CONSTRAINT "TreatmentPackageDay_day_check" CHECK ("dayNumber" BETWEEN 1 AND 90);
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_age_check" CHECK ("age" IS NULL OR "age" BETWEEN 0 AND 120);
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_gender_check" CHECK ("gender" IS NULL OR "gender" IN ('Male', 'Female', 'Other'));
-- At most one open (unpaid or paid) invoice per treatment; cancelled ones may pile up.
CREATE UNIQUE INDEX "Invoice_one_open_per_treatment" ON "Invoice"("panchakarmaId") WHERE "panchakarmaId" IS NOT NULL AND "status" <> 'Cancelled';

COMMIT;
