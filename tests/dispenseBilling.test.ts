import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createInventory, createPatient, day, signupClinic, uniq, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';
import { fiscalYear } from '../src/lib/time';

describe('prescription → dispense → invoice → payment', () => {
  let C: Clinic;
  let doc: Staff;
  let pharm: Staff;
  let rec: Staff;
  const FY = fiscalYear(new Date(), 'Asia/Kolkata');

  async function prescribe(items: Record<string, unknown>[]) {
    const p = await createPatient(C.admin);
    const v = await book(C.admin, { doctorId: doc.id, patientId: p.id, date: day(1), time: '10:00', force: true });
    expect(v.status).toBe(201);
    const rx = await doc.agent.post(`/api/prescriptions/visit/${v.body.id}`).send({ pathya: 'Light food', items });
    expect(rx.status, JSON.stringify(rx.body)).toBe(200);
    return { patientId: p.id, visitId: v.body.id as string, rx: rx.body as { id: string; items: { id: string; inventoryId: string | null }[] } };
  }

  beforeAll(async () => {
    C = await signupClinic('Money Clinic');
    doc = await addStaff(C, 'DOCTOR');
    pharm = await addStaff(C, 'PHARMACIST');
    rec = await addStaff(C, 'RECEPTIONIST');
  });

  it('saving validates items: unknown keys, missing medicine, bad quantity', async () => {
    const p = await createPatient(C.admin);
    const v = await book(C.admin, { doctorId: doc.id, patientId: p.id, date: day(1), time: '11:00', force: true });
    const url = `/api/prescriptions/visit/${v.body.id}`;
    expect((await doc.agent.post(url).send({ items: [{ dosage: '1', duration: '7d' }] })).status).toBe(400);
    expect((await doc.agent.post(url).send({ items: [{ customMedicineName: 'X', dosage: '1', duration: '7d', quantity: 0 }] })).status).toBe(400);
    expect((await doc.agent.post(url).send({ items: [{ customMedicineName: 'X', dosage: '1', duration: '7d', price: 5 }] })).status).toBe(400);
    expect((await doc.agent.post(url).send({ items: [], itemsBilling: {} })).status).toBe(400);
  });

  it('dispense: server prices, stock decrement, SALE ledger, numbered invoice — atomically', async () => {
    const inv = await createInventory(C.admin, { name: 'Triphala', price: 12.5, stockCount: 10 });
    const { rx, patientId } = await prescribe([
      { inventoryId: inv.id, dosage: '1-0-1', duration: '5 days', quantity: 3 },
      { customMedicineName: 'Kashaya (compounded)', dosage: '10ml', duration: '5 days', quantity: 2 },
    ]);
    const custom = rx.items.find((i) => !i.inventoryId)!;

    // pharmacist tries to override the inventory price: ignored; custom item priced by pharmacist
    const items: Record<string, unknown> = {
      [rx.items.find((i) => i.inventoryId)!.id]: { quantity: 3, unitPrice: 0.01 },
      [custom.id]: { quantity: 2, unitPrice: 40.1, discount: 0.2 },
    };
    const res = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({ items });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.prescription.status).toBe('Dispensed');
    // 3 × 12.50 + (2 × 40.10 − 0.20) = 37.50 + 80.00 = 117.50
    expect(res.body.invoice.totalAmount).toBe(117.5);
    expect(res.body.invoice.subTotal).toBe(117.7);
    expect(res.body.invoice.discount).toBe(0.2);
    expect(res.body.invoice.status).toBe('Unpaid');
    expect(res.body.invoice.invoiceNumber).toMatch(new RegExp(`^INV/${FY}/\\d{5}$`));

    const stock = await prisma.inventory.findUnique({ where: { id: inv.id } });
    expect(stock!.stockCount).toBe(7);
    const ledger = await prisma.inventoryTransaction.findMany({ where: { inventoryId: inv.id, type: 'SALE' } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0].quantityChange).toBe(-3);
    expect(ledger[0].userId).toBe(pharm.id);

    const pending = await rec.agent.get(`/api/billing/patients/${patientId}/pending`);
    expect(pending.body.unpaidInvoices.map((i: { id: string }) => i.id)).toContain(res.body.invoice.id);
  });

  it('cannot dispense twice (sequential or concurrent); stock deducted once', async () => {
    const inv = await createInventory(C.admin, { stockCount: 20 });
    const { rx } = await prescribe([{ inventoryId: inv.id, dosage: '1', duration: '3 days', quantity: 4 }]);
    const results = await Promise.all([1, 2, 3].map(() => pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({})));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await prisma.inventory.findUnique({ where: { id: inv.id } }))!.stockCount).toBe(16);
    expect(await prisma.invoice.count({ where: { prescriptionId: rx.id } })).toBe(1);
    const again = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({});
    expect(again.body.code).toBe('ALREADY_DISPENSED');
  });

  it('insufficient stock rolls everything back (status, stock, ledger, invoice)', async () => {
    const plenty = await createInventory(C.admin, { stockCount: 50 });
    const scarce = await createInventory(C.admin, { stockCount: 1 });
    const { rx } = await prescribe([
      { inventoryId: plenty.id, dosage: '1', duration: '3 days', quantity: 5 },
      { inventoryId: scarce.id, dosage: '1', duration: '3 days', quantity: 2 },
    ]);
    const res = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect((await prisma.prescription.findUnique({ where: { id: rx.id } }))!.status).toBe('Pending');
    expect((await prisma.inventory.findUnique({ where: { id: plenty.id } }))!.stockCount).toBe(50);
    expect(await prisma.inventoryTransaction.count({ where: { inventoryId: plenty.id, type: 'SALE' } })).toBe(0);
    expect(await prisma.invoice.count({ where: { prescriptionId: rx.id } })).toBe(0);
  });

  it('unknown item ids in the dispense body are rejected', async () => {
    const { rx } = await prescribe([{ customMedicineName: 'X', dosage: '1', duration: '1 day', quantity: 1 }]);
    const res = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({ items: { 'not-an-item': { quantity: 1 } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('UNKNOWN_ITEM');
  });

  it('a dispensed prescription can no longer be edited', async () => {
    const { rx, visitId } = await prescribe([{ customMedicineName: 'X', dosage: '1', duration: '1 day', quantity: 1 }]);
    expect((await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({})).status).toBe(200);
    const edit = await doc.agent.post(`/api/prescriptions/visit/${visitId}`).send({ items: [] });
    expect(edit.status).toBe(409);
    expect(edit.body.code).toBe('ALREADY_DISPENSED');
  });

  it('role checks: doctor cannot dispense, pharmacist cannot prescribe', async () => {
    const { rx, visitId } = await prescribe([{ customMedicineName: 'X', dosage: '1', duration: '1 day', quantity: 1 }]);
    expect((await doc.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({})).status).toBe(403);
    expect((await pharm.agent.post(`/api/prescriptions/visit/${visitId}`).send({ items: [] })).status).toBe(403);
  });

  it('idempotency: a retried request is replayed, not re-executed', async () => {
    const inv = await createInventory(C.admin, { stockCount: 10 });
    const { rx } = await prescribe([{ inventoryId: inv.id, dosage: '1', duration: '1 day', quantity: 2 }]);
    const key = uniq('idem-key-');
    const first = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).set('Idempotency-Key', key).send({});
    const retry = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).set('Idempotency-Key', key).send({});
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.invoice.id).toBe(first.body.invoice.id);
    expect((await prisma.inventory.findUnique({ where: { id: inv.id } }))!.stockCount).toBe(8);

    const reused = await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).set('Idempotency-Key', key).send({ items: {} });
    expect(reused.status).toBe(422);
    const otherUser = await C.admin.post(`/api/prescriptions/${rx.id}/dispense`).set('Idempotency-Key', key).send({});
    expect(otherUser.status).toBe(422);
  });

  describe('billing', () => {
    it('server computes totals; a stale client total → 409 PRICE_MISMATCH', async () => {
      const p = await createPatient(C.admin);
      const inv = await createInventory(C.admin, { price: 99.99 });
      const bad = await rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({
        items: [{ description: 'Oil', quantity: 2, inventoryId: inv.id }],
        totalAmount: 150,
      });
      expect(bad.status).toBe(409);
      expect(bad.body.code).toBe('PRICE_MISMATCH');
      expect(bad.body.details.totalAmount).toBe(199.98);
      const good = await rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({
        items: [{ description: 'Oil', quantity: 2, inventoryId: inv.id }, { description: 'Consultation', quantity: 1, unitPrice: 0.1 }],
        totalAmount: 200.08,
      });
      expect(good.status).toBe(201);
      expect(good.body.totalAmount).toBe(200.08);
    });

    it('rejects negative/fractional-paisa amounts and over-sized discounts', async () => {
      const p = await createPatient(C.admin);
      const url = `/api/billing/patients/${p.id}/invoice`;
      expect((await rec.agent.post(url).send({ items: [{ description: 'x', quantity: 1, unitPrice: -5 }] })).status).toBe(400);
      expect((await rec.agent.post(url).send({ items: [{ description: 'x', quantity: 1, unitPrice: 1.005 }] })).status).toBe(400);
      expect((await rec.agent.post(url).send({ items: [{ description: 'x', quantity: 1, unitPrice: 10, discount: 11 }] })).status).toBe(400);
      expect((await rec.agent.post(url).send({ items: [] })).status).toBe(400);
    });

    it('invoice numbers are sequential and unique per clinic, even under concurrency', async () => {
      const p = await createPatient(C.admin);
      const results = await Promise.all(
        Array.from({ length: 6 }, () => rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({ items: [{ description: 'x', quantity: 1, unitPrice: 1 }] })),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      const all = await prisma.invoice.findMany({ where: { organizationId: C.orgId, invoiceNumber: { startsWith: `INV/${FY}/` } }, select: { invoiceNumber: true } });
      const nums = all.map((i) => Number(i.invoiceNumber!.split('/')[2])).sort((a, b) => a - b);
      expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1)); // 1..n, no gaps, no dupes

      // another clinic starts at 00001
      const other = await signupClinic();
      const op = await createPatient(other.admin);
      const first = await other.admin.post(`/api/billing/patients/${op.id}/invoice`).send({ items: [{ description: 'x', quantity: 1, unitPrice: 1 }] });
      expect(first.body.invoiceNumber).toBe(`INV/${FY}/00001`);
    });

    it('payment is recorded once, even when clicked twice at the same time', async () => {
      const p = await createPatient(C.admin);
      const invoice = (await rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({ items: [{ description: 'x', quantity: 1, unitPrice: 500 }] })).body;
      const pays = await Promise.all([1, 2, 3].map(() => rec.agent.post(`/api/billing/invoice/${invoice.id}/pay`).send({ paymentMethod: 'UPI' })));
      expect(pays.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      const income = await prisma.financialTransaction.findMany({ where: { invoiceId: invoice.id } });
      expect(income).toHaveLength(1);
      expect(Number(income[0].amount)).toBe(500);
      expect(income[0].type).toBe('INCOME');
      const paid = await prisma.invoice.findUnique({ where: { id: invoice.id } });
      expect(paid!.status).toBe('Paid');
      expect(paid!.paymentMethod).toBe('UPI');
      expect(paid!.paidAt).toBeTruthy();
      expect((await rec.agent.post(`/api/billing/invoice/${invoice.id}/pay`).send({ paymentMethod: 'Bitcoin' })).status).toBe(400);
    });

    it('only unpaid invoices can be cancelled; cancelled ones cannot be paid', async () => {
      const p = await createPatient(C.admin);
      const a = (await rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({ items: [{ description: 'x', quantity: 1, unitPrice: 5 }] })).body;
      const b = (await rec.agent.post(`/api/billing/patients/${p.id}/invoice`).send({ items: [{ description: 'y', quantity: 1, unitPrice: 5 }] })).body;
      expect((await rec.agent.post(`/api/billing/invoice/${a.id}/cancel`).send({ reason: 'Duplicate' })).status).toBe(200);
      expect((await rec.agent.post(`/api/billing/invoice/${a.id}/pay`).send({ paymentMethod: 'Cash' })).body.code).toBe('INVOICE_CANCELLED');
      await rec.agent.post(`/api/billing/invoice/${b.id}/pay`).send({ paymentMethod: 'Cash' });
      expect((await rec.agent.post(`/api/billing/invoice/${b.id}/cancel`).send({ reason: 'oops' })).body.code).toBe('NOT_CANCELLABLE');
    });

    it('a prescription can only be billed once', async () => {
      const { rx, patientId } = await prescribe([{ customMedicineName: 'X', dosage: '1', duration: '1 day', quantity: 1 }]);
      await pharm.agent.post(`/api/prescriptions/${rx.id}/dispense`).send({ items: { [rx.items[0].id]: { quantity: 1, unitPrice: 10 } } });
      const again = await rec.agent.post(`/api/billing/patients/${patientId}/invoice`).send({ prescriptionId: rx.id, items: [{ description: 'x', quantity: 1, unitPrice: 10 }] });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('ALREADY_BILLED');
    });
  });

  describe('inventory', () => {
    it('manual adjustments are ledgered and can never make stock negative', async () => {
      const inv = await createInventory(C.admin, { stockCount: 5 });
      expect((await pharm.agent.post(`/api/inventory/${inv.id}/adjust`).send({ change: -6, type: 'ADJUSTMENT', reason: 'count' })).body.code).toBe(
        'INSUFFICIENT_STOCK',
      );
      expect((await pharm.agent.post(`/api/inventory/${inv.id}/adjust`).send({ change: 10, type: 'RESTOCK', reason: 'Supplier delivery' })).status).toBe(200);
      expect((await pharm.agent.post(`/api/inventory/${inv.id}/adjust`).send({ change: -3, type: 'EXPIRED', reason: 'Expired batch' })).body.stockCount).toBe(12);
      expect((await pharm.agent.post(`/api/inventory/${inv.id}/adjust`).send({ change: 3, type: 'EXPIRED', reason: 'wrong sign' })).body.code).toBe('BAD_ADJUSTMENT');
      const ledger = await pharm.agent.get(`/api/inventory/${inv.id}/ledger`);
      expect(ledger.body.data.map((r: { quantityChange: number }) => r.quantityChange)).toEqual([-3, 10, 5]);
      // stock can only change through the ledger
      expect((await pharm.agent.patch(`/api/inventory/${inv.id}`).send({ stockCount: 999 })).status).toBe(400);
    });

    it('price changes are audited', async () => {
      const inv = await createInventory(C.admin, { price: 10 });
      await pharm.agent.patch(`/api/inventory/${inv.id}`).send({ price: 12 });
      const log = await prisma.auditLog.findFirst({ where: { entityId: inv.id, action: 'inventory.update' } });
      expect(log!.changes).toEqual({ before: { price: 10 }, after: { price: 12 } });
    });
  });

  it('finance ledger: only finance roles; totals computed exactly', async () => {
    expect((await rec.agent.get('/api/finance/transactions')).status).toBe(403);
    expect((await doc.agent.get('/api/finance/transactions')).status).toBe(403);
    await C.admin.post('/api/finance/transactions').send({ type: 'EXPENSE', amount: 0.1, category: 'Misc' });
    await C.admin.post('/api/finance/transactions').send({ type: 'EXPENSE', amount: 0.2, category: 'Misc' });
    expect((await C.admin.post('/api/finance/transactions').send({ type: 'EXPENSE', amount: 0, category: 'Misc' })).status).toBe(400);
    const list = await C.admin.get('/api/finance/transactions?type=EXPENSE');
    expect(list.body.summary.expense).toBe(0.3);
  });
});
