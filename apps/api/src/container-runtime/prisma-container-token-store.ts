import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../database/prisma.service';
import { deriveContainerRuntimeSubkey } from './container-secret-kdf';
import type { HostTlsBundle } from './container-runtime.types';
import type { AsyncBootstrapTokenStore } from './host-bootstrap-token.service';

export interface AsyncExecJtiStore {
  consumeJtiOnceAsync(jtiHash: string, expMs: number): Promise<boolean>;
}

type EncryptedEnvelope = {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
};

@Injectable()
export class PrismaContainerRuntimeTokenStore implements AsyncBootstrapTokenStore, AsyncExecJtiStore {
  private readonly encryptionKey: Buffer;

  constructor(private readonly prisma: PrismaService) {
    const derivedHex = deriveContainerRuntimeSubkey('host_bootstrap_at_rest', {
      explicitEnvVar: 'OPENSTACK_CONTAINER_BOOTSTRAP_SECRET',
    });
    this.encryptionKey = Buffer.from(derivedHex, 'hex');
  }

  private encryptBundle(bundle: HostTlsBundle): EncryptedEnvelope {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  private decryptBundle(envelope: unknown): HostTlsBundle | null {
    if (!envelope || typeof envelope !== 'object') return null;
    const raw = envelope as Partial<EncryptedEnvelope>;
    if (raw.v !== 1 || typeof raw.iv !== 'string' || typeof raw.tag !== 'string' || typeof raw.ciphertext !== 'string') {
      return null;
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey,
      Buffer.from(raw.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(raw.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8')) as HostTlsBundle;
  }

  async putPendingAsync(jtiHash: string, bundle: HostTlsBundle, expMs: number): Promise<void> {
    const encrypted = this.encryptBundle(bundle);
    await this.prisma.containerRuntimeToken.upsert({
      where: { jtiHash },
      create: {
        jtiHash,
        tokenKind: 'host_bootstrap',
        payloadJson: encrypted,
        expiresAt: new Date(expMs),
        consumedAt: null,
      },
      update: {
        tokenKind: 'host_bootstrap',
        payloadJson: encrypted,
        expiresAt: new Date(expMs),
        consumedAt: null,
      },
    });
  }

  /**
   * Atomically consumes a pending bootstrap token across all API replicas using a conditional UPDATE.
   * Also scrubs the encrypted private key payload from the row once consumed.
   */
  async takePendingOnceAsync(
    jtiHash: string,
    nowMs = Date.now(),
  ): Promise<{ status: 'consumed'; bundle: HostTlsBundle } | { status: 'replayed' | 'missing' }> {
    return this.takePendingOnceAtomicCte(jtiHash, new Date(nowMs));
  }

  private async takePendingOnceAtomicCte(
    jtiHash: string,
    now: Date,
  ): Promise<{ status: 'consumed'; bundle: HostTlsBundle } | { status: 'replayed' | 'missing' }> {
    const rows = await this.prisma.$queryRaw<Array<{ payloadJson: unknown }>>`
      WITH target AS (
        SELECT "jtiHash", "payloadJson"
        FROM "ContainerRuntimeToken"
        WHERE "jtiHash" = ${jtiHash}
          AND "tokenKind" = 'host_bootstrap'
          AND "consumedAt" IS NULL
          AND "expiresAt" > ${now}
        FOR UPDATE SKIP LOCKED
      ),
      updated AS (
        UPDATE "ContainerRuntimeToken" t
        SET "consumedAt" = ${now}, "payloadJson" = '{}'::jsonb
        FROM target
        WHERE t."jtiHash" = target."jtiHash"
          AND t."consumedAt" IS NULL
        RETURNING target."payloadJson" AS "payloadJson"
      )
      SELECT "payloadJson" FROM updated
    `;

    if (rows.length === 1) {
      const bundle = this.decryptBundle(rows[0]!.payloadJson);
      if (bundle) {
        return { status: 'consumed', bundle };
      }
      return { status: 'missing' };
    }

    const existing = await this.prisma.containerRuntimeToken.findUnique({
      where: { jtiHash },
      select: { consumedAt: true, tokenKind: true },
    });
    if (existing && existing.tokenKind === 'host_bootstrap' && existing.consumedAt !== null) {
      return { status: 'replayed' };
    }
    return { status: 'missing' };
  }

  async revokeAsync(jtiHash: string, nowMs = Date.now()): Promise<boolean> {
    const result = await this.prisma.containerRuntimeToken.updateMany({
      where: { jtiHash, tokenKind: 'host_bootstrap', consumedAt: null },
      data: { consumedAt: new Date(nowMs), payloadJson: {} },
    });
    return result.count > 0;
  }

  async pruneExpiredAsync(nowMs = Date.now()): Promise<number> {
    const result = await this.prisma.containerRuntimeToken.deleteMany({
      where: { expiresAt: { lte: new Date(nowMs) } },
    });
    return result.count;
  }

  /**
   * Atomically claims a single-use container exec WebSocket JTI across all replicas.
   * Returns true iff this replica was the first to consume the JTI; false on replay.
   */
  async consumeJtiOnceAsync(jtiHash: string, expMs: number): Promise<boolean> {
    const now = new Date();
    const expiresAt = new Date(expMs);
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO "ContainerRuntimeToken" ("jtiHash", "tokenKind", "payloadJson", "expiresAt", "consumedAt", "createdAt")
      VALUES (${jtiHash}, 'container_exec', '{}'::jsonb, ${expiresAt}, ${now}, ${now})
      ON CONFLICT ("jtiHash") DO NOTHING
    `;
    return Number(inserted) === 1;
  }
}
