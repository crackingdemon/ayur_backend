import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import * as billingService from '../services/billing.service';

const lineSchema = strictObject({
  description: requiredText(200),
  quantity: z.number().int().min(1).max(100_000),
  unitPrice: rupeesSchema.optional(),
  discount: rupeesSchema.optional(),
  // accepted for compatibility; the server always recomputes line totals
  totalPrice: rupeesSchema.optional(),
  inventoryId: idSchema.optional(),
});

const createInvoiceSchema = strictObject({
  prescriptionId: idSchema.optional(),
  items: z.array(lineSchema).min(1, 'Add at least one item').max(200),
  // Optional client totals: if sent they must match the server's computation.
  subTotal: rupeesSchema.optional(),
  discount: rupeesSchema.optional(),
  totalAmount: rupeesSchema.optional(),
});

const payInvoiceSchema = strictObject({ paymentMethod: z.enum(billingService.PAYMENT_METHODS) });
const cancelSchema = strictObject({ reason: z.string().trim().min(3, 'Give a reason').max(500) });

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/patients/:patientId/pending',
    access: { permission: 'billing:read' },
    handler: async (req, res) => {
      res.json(await billingService.getPatientPendingBills(getCtx(req), parse(idSchema, req.params.patientId)));
    },
  },
  {
    method: 'post',
    path: '/patients/:patientId/invoice',
    access: { permission: 'billing:write' },
    idempotent: true,
    handler: async (req, res) => {
      const patientId = parse(idSchema, req.params.patientId);
      const body = parse(createInvoiceSchema, req.body);
      res.status(201).json(await billingService.createInvoice(getCtx(req), patientId, body));
    },
  },
  {
    method: 'post',
    path: '/invoice/:invoiceId/pay',
    access: { permission: 'billing:write' },
    idempotent: true,
    handler: async (req, res) => {
      const invoiceId = parse(idSchema, req.params.invoiceId);
      const body = parse(payInvoiceSchema, req.body);
      res.json(await billingService.processPayment(getCtx(req), invoiceId, body.paymentMethod));
    },
  },
  {
    method: 'post',
    path: '/invoice/:invoiceId/cancel',
    access: { permission: 'billing:write' },
    handler: async (req, res) => {
      const invoiceId = parse(idSchema, req.params.invoiceId);
      const body = parse(cancelSchema, req.body);
      res.json(await billingService.cancelInvoice(getCtx(req), invoiceId, body.reason));
    },
  },
];

export const billingRoutes = buildRouter('/api/billing', routes);
