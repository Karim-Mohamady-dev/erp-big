import InvoicePrint from "@/components/InvoicePrint";

export default async function PurchaseInvoicePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <InvoicePrint kind="purchases" invoiceId={id} />;
}
