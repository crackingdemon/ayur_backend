-- Patient emails: addresses on patients and online requests, the online-consultation flag,
-- meeting links (clinic-wide and per Vaidya), the on/off switch, and the email outbox.
-- Additive only: new nullable columns, columns with constant defaults (no table rewrite) and a new table.

-- AlterTable
ALTER TABLE "BookingRequest" ADD COLUMN     "email" TEXT;

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "emailPatients" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "meetingLink" TEXT;

-- AlterTable
ALTER TABLE "OrganizationMember" ADD COLUMN     "meetingLink" TEXT;

-- AlterTable
ALTER TABLE "Patient" ADD COLUMN     "email" TEXT;

-- AlterTable
ALTER TABLE "Visit" ADD COLUMN     "isOnline" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EmailOutbox" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "visitId" TEXT,
    "kind" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "toName" TEXT,
    "cc" TEXT[],
    "replyTo" TEXT,
    "fromName" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "html" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "ics" TEXT,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "providerRef" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EmailOutbox_status_nextAttemptAt_idx" ON "EmailOutbox"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "EmailOutbox_organizationId_visitId_createdAt_idx" ON "EmailOutbox"("organizationId", "visitId", "createdAt");

-- CreateIndex
CREATE INDEX "EmailOutbox_organizationId_createdAt_idx" ON "EmailOutbox"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "EmailOutbox" ADD CONSTRAINT "EmailOutbox_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailOutbox" ADD CONSTRAINT "EmailOutbox_visitId_organizationId_fkey" FOREIGN KEY ("visitId", "organizationId") REFERENCES "Visit"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

