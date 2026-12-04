-- Old database roles are migration candidates, never verified authorization.
ALTER TYPE "RoleAssignmentStatus" ADD VALUE IF NOT EXISTS 'pending';
