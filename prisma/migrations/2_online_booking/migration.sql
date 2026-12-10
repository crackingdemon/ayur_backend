-- AlterTable
ALTER TABLE "Facility" ADD COLUMN     "onlineBooking" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "onlineSlotMinutes" INTEGER NOT NULL DEFAULT 30;

-- CreateTable
CREATE TABLE "OnlineBookingHours" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "facilityId" TEXT NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnlineBookingHours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnlineBookingClosure" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "facilityId" TEXT NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnlineBookingClosure_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OnlineBookingHours_organizationId_facilityId_dayOfWeek_idx" ON "OnlineBookingHours"("organizationId", "facilityId", "dayOfWeek");

-- CreateIndex
CREATE INDEX "OnlineBookingClosure_organizationId_facilityId_endDate_idx" ON "OnlineBookingClosure"("organizationId", "facilityId", "endDate");

-- AddForeignKey
ALTER TABLE "OnlineBookingHours" ADD CONSTRAINT "OnlineBookingHours_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineBookingClosure" ADD CONSTRAINT "OnlineBookingClosure_facilityId_organizationId_fkey" FOREIGN KEY ("facilityId", "organizationId") REFERENCES "Facility"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;


-- Guard rails the app also enforces (Prisma does not manage CHECK constraints).
ALTER TABLE "Facility" ADD CONSTRAINT "Facility_onlineSlotMinutes_check" CHECK ("onlineSlotMinutes" >= 5 AND "onlineSlotMinutes" <= 240);
ALTER TABLE "OnlineBookingHours" ADD CONSTRAINT "OnlineBookingHours_range_check" CHECK ("dayOfWeek" BETWEEN 0 AND 6 AND "startMinute" >= 0 AND "startMinute" < "endMinute" AND "endMinute" <= 1440);
ALTER TABLE "OnlineBookingClosure" ADD CONSTRAINT "OnlineBookingClosure_dates_check" CHECK ("startDate" ~ '^\d{4}-\d{2}-\d{2}$' AND "endDate" ~ '^\d{4}-\d{2}-\d{2}$' AND "startDate" <= "endDate");
