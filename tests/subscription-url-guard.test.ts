import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
vi.mock('@/lib/auth', () => ({ getCurrentUser: vi.fn(async () => ({ id: 'test-user' })) }));
vi.mock('@/lib/security', () => ({ verifyCsrf: vi.fn(() => true), jsonError: (error: string, status: number) => Response.json({ error }, { status }) }));
vi.mock('@/lib/rate-limit', () => ({ consumeRate: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/db', () => ({ prisma: { serviceSubscription: { findFirst: vi.fn(async () => ({ status: 'PENDING', paidIndex: -1 })) } } }));
vi.mock('@/lib/services/subscriptions', () => ({ startServicePayment: vi.fn(), stopSubscription: vi.fn(), reconcileServiceCycle: vi.fn(), serviceErrorMessage: () => 'Ошибка' }));
import { startServicePayment } from '@/lib/services/subscriptions';
import { POST } from '@/app/api/subscriptions/[id]/route';
const request = () => new NextRequest('https://example.test/api/subscriptions/s', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pay' }) });
it('never returns a stored unapproved URL even if its status is FORM_SHOWED', async () => {
  vi.mocked(startServicePayment).mockResolvedValueOnce({ status: 'FORM_SHOWED', paymentUrl: 'https://unapproved.example/test' } as never);
  const response = await POST(request(), { params: Promise.resolve({ id: 's' }) });
  expect(response.status).toBe(409);
  expect(JSON.stringify(await response.json())).not.toContain('unapproved.example');
});
it('returns a bank-confirmed approved URL', async () => {
  vi.mocked(startServicePayment).mockResolvedValueOnce({ status: 'NEW', paymentUrl: 'https://pay.linksecurepayment.com/test' } as never);
  const response = await POST(request(), { params: Promise.resolve({ id: 's' }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ paymentUrl: 'https://pay.linksecurepayment.com/test' });
});
