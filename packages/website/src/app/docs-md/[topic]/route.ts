import { markdownResponse } from "@/lib/agent-pages";
import { getProductDoc, PRODUCT_DOCS, renderProductDoc } from "@/lib/product-docs";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return PRODUCT_DOCS.map((doc) => ({ topic: doc.slug }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ topic: string }> }): Promise<Response> {
  const { topic } = await params;
  const doc = getProductDoc(topic);
  if (!doc) return new Response("Not found", { status: 404 });
  return markdownResponse(renderProductDoc(doc), `/docs/${doc.slug}`);
}
