-- Online booking: a slot can be held by a limited number of patients
-- (pending online requests + appointments at that branch and time).

-- AlterTable
ALTER TABLE "Facility" ADD COLUMN     "onlineSlotCapacity" INTEGER NOT NULL DEFAULT 1;

-- CreateIndex
CREATE INDEX "BookingRequest_organizationId_facilityId_preferredDate_idx" ON "BookingRequest"("organizationId", "facilityId", "preferredDate");

-- Guard rails the app also enforces (Prisma cannot express CHECK constraints).
ALTER TABLE "Facility" ADD CONSTRAINT "Facility_onlineSlotCapacity_check" CHECK ("onlineSlotCapacity" BETWEEN 1 AND 10);
