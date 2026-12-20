import InvoicePrint from "@/components/InvoicePrint";

export default async function SalesInvoicePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <InvoicePrint kind="sales" invoiceId={id} />;
}
