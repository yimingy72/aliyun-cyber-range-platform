-- Student numbers are profile metadata, not a global identity key.
DROP INDEX "PlatformUser_studentNo_key";
CREATE INDEX "PlatformUser_studentNo_idx" ON "PlatformUser"("studentNo");
