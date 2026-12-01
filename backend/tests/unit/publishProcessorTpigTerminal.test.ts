/**
 * A TPIG REQUIRED refusal in publishProcessor Step 4b.2 is deterministic (UNREADABLE is transient and retries), so it must not enter a BullMQ retry loop: it throws
 * bullmq's UnrecoverableError (same mechanism as virality-38 E2-B2 for Step 4b), keeps skipQueueStatusUpdate, and the
 * thrown error really is an UnrecoverableError at runtime (bullmq stops retrying on that class).
 */
import { readFileSync } from 'fs';
import { UnrecoverableError } from 'bullmq';

const src = readFileSync('backend/queue/jobProcessors/publishProcessor.ts', 'utf8');
const block = src.slice(src.indexOf('// Step 4b.2: TPIG'), src.indexOf('// Step 4c:'));

describe('publishProcessor Step 4b.2 (TPIG) is terminal for BullMQ', () => {
  it('the scenario exists: the TPIG block is present and refuses with tpigUse.code', () => {
    expect(block.length).toBeGreaterThan(0);
    expect(block).toMatch(/if \(tpigUse\.use === false\)/);
    expect(block).toMatch(/throw tpigBlocked;/);
  });
  it('the refusal is an UnrecoverableError (no retry loop) and keeps skipQueueStatusUpdate', () => {
    expect(src).toMatch(/import \{ Job, UnrecoverableError \} from 'bullmq';/);
    expect(block).toMatch(/new UnrecoverableError\(tpigUse\.code\)/);
    // E-2: only the transient UNREADABLE code takes the retryable plain-Error branch (behaviour: tpigGatePublishWorker).
    expect(block).toMatch(/const tpigTransient = tpigUse\.code === 'TPIG_AGREEMENT_UNREADABLE'/);
    expect(block).toMatch(/if \(tpigTransient\) \{[\s\S]*?new Error\(tpigUse\.code\)[\s\S]*?throw tpigUnreadable;/);
    expect(block).toMatch(/tpigBlocked\.skipQueueStatusUpdate = true/);
  });
  it('CONTROL: bullmq UnrecoverableError is a real Error subclass with the code as message', () => {
    const e: Error & { skipQueueStatusUpdate?: true } = new UnrecoverableError('TPIG_AGREEMENT_REQUIRED');
    e.skipQueueStatusUpdate = true;
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(UnrecoverableError);
    expect(e.message).toBe('TPIG_AGREEMENT_REQUIRED');
  });
});
