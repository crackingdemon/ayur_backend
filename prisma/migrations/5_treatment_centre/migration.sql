-- Treatment-centre Panchakarma: a therapy list, therapists and therapy rooms, several sessions
-- per course day (therapy, time, room, therapist, what was recorded), therapies planned per
-- package day, and reusable prescription templates.
-- Purely additive: existing courses and day plans are untouched (a day without sessions is
-- ticked as a whole, exactly as before).
BEGIN;
-- CreateTable
CREATE TABLE "Therapy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'Other',
    "durationMinutes" INTEGER NOT NULL DEFAULT 45,
    "price" DECIMAL(12,2),
    "material" TEXT,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Therapy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Therapist" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "facilityId" TEXT,
    "name" TEXT NOT NULL,
    "gender" TEXT NOT NULL,
    "phone" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Therapist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TherapyRoom" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "facilityId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TherapyRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreatmentPackageSession" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "dayNumber" INTEGER NOT NULL,
    "therapyId" TEXT,
    "name" TEXT NOT NULL,
    "phase" TEXT,
    "material" TEXT,
    "durationMinutes" INTEGER NOT NULL DEFAULT 45,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "TreatmentPackageSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PanchakarmaSession" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "treatmentId" TEXT NOT NULL,
    "dayId" TEXT NOT NULL,
    "therapyId" TEXT,
    "name" TEXT NOT NULL,
    "phase" TEXT,
    "material" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "startMinute" INTEGER,
    "durationMinutes" INTEGER NOT NULL DEFAULT 45,
    "therapistId" TEXT,
    "assistantId" TEXT,
    "roomId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedById" TEXT,
    "completedBy" TEXT,
    "bpBefore" TEXT,
    "bpAfter" TEXT,
    "pulseBefore" INTEGER,
    "pulseAfter" INTEGER,
    "weightKg" DECIMAL(5,2),
    "doseMl" INTEGER,
    "vegaCount" INTEGER,
    "observations" TEXT,
    "reaction" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PanchakarmaSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrescriptionTemplate" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "pathya" TEXT,
    "apathya" TEXT,
    "vihara" TEXT,
    "notes" TEXT,
    "createdById" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrescriptionTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Therapy_organizationId_active_idx" ON "Therapy"("organizationId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "Therapy_id_organizationId_key" ON "Therapy"("id", "organizationId");

-- CreateIndex
CREATE INDEX "Therapist_organizationId_active_idx" ON "Therapist"("organizationId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "Therapist_id_organizationId_key" ON "Therapist"("id", "organizationId");

-- CreateIndex
CREATE INDEX "TherapyRoom_organizationId_facilityId_active_idx" ON "TherapyRoom"("organizationId", "facilityId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "TherapyRoom_id_organizationId_key" ON "TherapyRoom"("id", "organizationId");

-- CreateIndex
CREATE INDEX "TreatmentPackageSession_packageId_dayNumber_idx" ON "TreatmentPackageSession"("packageId", "dayNumber");

-- CreateIndex
CREATE INDEX "PanchakarmaSession_treatmentId_idx" ON "PanchakarmaSession"("treatmentId");

-- CreateIndex
CREATE INDEX "PanchakarmaSession_dayId_idx" ON "PanchakarmaSession"("dayId");

-- CreateIndex
CREATE INDEX "PanchakarmaSession_organizationId_therapistId_idx" ON "PanchakarmaSession"("organizationId", "therapistId");

-- CreateIndex
CREATE INDEX "PanchakarmaSession_organizationId_assistantId_idx" ON "PanchakarmaSession"("organizationId", "assistantId");

-- CreateIndex
CREATE INDEX "PanchakarmaSession_organizationId_roomId_idx" ON "PanchakarmaSession"("organizationId", "roomId");

-- CreateIndex
CREATE INDEX "PrescriptionTemplate_organizationId_name_idx" ON "PrescriptionTemplate"("organizationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "PrescriptionTemplate_id_organizationId_key" ON "PrescriptionTemplate"("id", "organizationId");

-- CreateIndex
CREATE INDEX "PanchakarmaDay_organizationId_date_idx" ON "PanchakarmaDay"("organizationId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "PanchakarmaDay_id_organizationId_key" ON "PanchakarmaDay"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "Therapy" ADD CONSTRAINT "Therapy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Therapist" ADD CONSTRAINT "Therapist_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Therapist" ADD CONSTRAINT "Therapist_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TherapyRoom" ADD CONSTRAINT "TherapyRoom_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TherapyRoom" ADD CONSTRAINT "TherapyRoom_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreatmentPackageSession" ADD CONSTRAINT "TreatmentPackageSession_packageId_organizationId_fkey" FOREIGN KEY ("packageId", "organizationId") REFERENCES "TreatmentPackage"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreatmentPackageSession" ADD CONSTRAINT "TreatmentPackageSession_therapyId_organizationId_fkey" FOREIGN KEY ("therapyId", "organizationId") REFERENCES "Therapy"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_treatmentId_organizationId_fkey" FOREIGN KEY ("treatmentId", "organizationId") REFERENCES "PanchakarmaTreatment"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_dayId_organizationId_fkey" FOREIGN KEY ("dayId", "organizationId") REFERENCES "PanchakarmaDay"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_therapyId_organizationId_fkey" FOREIGN KEY ("therapyId", "organizationId") REFERENCES "Therapy"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_therapistId_organizationId_fkey" FOREIGN KEY ("therapistId", "organizationId") REFERENCES "Therapist"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_assistantId_organizationId_fkey" FOREIGN KEY ("assistantId", "organizationId") REFERENCES "Therapist"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_roomId_organizationId_fkey" FOREIGN KEY ("roomId", "organizationId") REFERENCES "TherapyRoom"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrescriptionTemplate" ADD CONSTRAINT "PrescriptionTemplate_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Guard rails the app also enforces (Prisma cannot express CHECK constraints).
ALTER TABLE "Therapy" ADD CONSTRAINT "Therapy_values_check" CHECK (
  "phase" IN ('Purvakarma', 'Pradhanakarma', 'Paschatkarma', 'Other')
  AND "durationMinutes" BETWEEN 5 AND 480
  AND ("price" IS NULL OR "price" >= 0));
ALTER TABLE "Therapist" ADD CONSTRAINT "Therapist_gender_check" CHECK ("gender" IN ('Male', 'Female', 'Other'));
ALTER TABLE "TreatmentPackageSession" ADD CONSTRAINT "TreatmentPackageSession_values_check" CHECK (
  "dayNumber" BETWEEN 1 AND 90 AND "durationMinutes" BETWEEN 5 AND 480);
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_status_check" CHECK ("status" IN ('Pending', 'InProgress', 'Completed', 'Missed'));
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_time_check" CHECK (
  ("startMinute" IS NULL OR "startMinute" BETWEEN 0 AND 1439) AND "durationMinutes" BETWEEN 5 AND 480);
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_staff_check" CHECK (
  "assistantId" IS NULL OR "therapistId" IS NULL OR "assistantId" <> "therapistId");
ALTER TABLE "PanchakarmaSession" ADD CONSTRAINT "PanchakarmaSession_record_check" CHECK (
  ("pulseBefore" IS NULL OR "pulseBefore" BETWEEN 20 AND 250)
  AND ("pulseAfter" IS NULL OR "pulseAfter" BETWEEN 20 AND 250)
  AND ("weightKg" IS NULL OR "weightKg" BETWEEN 1 AND 400)
  AND ("doseMl" IS NULL OR "doseMl" BETWEEN 0 AND 5000)
  AND ("vegaCount" IS NULL OR "vegaCount" BETWEEN 0 AND 100));

COMMIT;
