BEGIN;

ALTER TABLE public."PlaybackSession" ADD COLUMN "ownerEpoch" UUID;
UPDATE public."PlaybackSession" SET "ownerEpoch" = gen_random_uuid()
WHERE "activeDeviceId" IS NOT NULL AND "leaseUntil" IS NOT NULL;

ALTER TABLE public."PlaybackDevice"
    ADD COLUMN "disconnectedAt" TIMESTAMP(3),
    ADD COLUMN "supportsOwnerEpoch" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
