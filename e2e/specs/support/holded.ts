import { callHolded } from "../../scripts/holded.ts";
import { readSeed } from "../../scripts/seed.ts";

type HoldedInvoice = {
  document_number: string | null;
  status: string;
  payments_detail: { amount: string }[];
};

/** Creates an invoice in the run's numbering series for the run's contact and approves it. */
export async function createApprovedInvoice({ price, language }: { price: number; language: string }) {
  const { seriesId, contactId } = await readSeed();
  if (!seriesId || !contactId) throw new Error("The e2e seed has no numbering series or contact");
  const { data } = await callHolded<{ id: string }>("POST", "/invoices", {
    body: {
      contact_id: contactId,
      number_line_id: seriesId,
      date: new Date().toISOString().slice(0, 10),
      language,
      currency: "eur",
      items: [{ name: "E2E item", units: 1, price, taxes: [] }],
    },
  });
  await callHolded("POST", `/invoices/${data.id}/approve`);
  const invoice = await readInvoice(data.id);
  if (!invoice.documentNumber) throw new Error("Holded gave the approved invoice no number");
  return { invoiceId: data.id, documentNumber: invoice.documentNumber };
}

/** Amounts as Holded returns them with `X-Number-Format: dot`, for example "121.00". */
export async function readInvoice(invoiceId: string) {
  const { data } = await callHolded<HoldedInvoice>("GET", `/invoices/${invoiceId}`);
  return {
    documentNumber: data.document_number,
    status: data.status,
    payments: data.payments_detail.map(({ amount }) => amount),
  };
}
