import { requireDevice } from "@/lib/api/auth";
import { updateRestock, deleteRestock } from "@/lib/services/restock";
import { fromGuardFailure, jsonError, jsonOk, readJsonBody } from "@/lib/api/respond";
import { revalidateRestockPaths } from "@/lib/services/revalidate";
import type { SumberDana } from "@/lib/services/kas";

type Params = { params: Promise<{ id: string; restockId: string }> };

/** Optional `{ rekening, tunai, tanpaKas }` — where the money went back to (or
 * came from, if the total grew). Left out = no pocket, like POST restock. */
function readSumber(v: unknown): SumberDana | undefined {
  return v && typeof v === "object" ? (v as SumberDana) : undefined;
}

/** Edit a restock (owner only). Moves stok/HPP, and Keuangan by the
 * difference in the purchase total. */
export async function PATCH(req: Request, { params }: Params) {
  const guard = await requireDevice(req, { role: "owner" });
  if (!guard.ok) return fromGuardFailure(guard);

  const { id: produkId, restockId } = await params;
  const body = await readJsonBody(req);
  if (!body || typeof body !== "object") {
    return jsonError("Body permintaan tidak valid.", 400);
  }
  const { qty, hargaBeli, tanggal, sumber } = body as Record<string, unknown>;

  const result = await updateRestock({
    restockId,
    produkId,
    qty,
    hargaBeli,
    tanggal: typeof tanggal === "string" ? tanggal : "",
    sumber: readSumber(sumber),
  });
  if (!result.ok) return jsonError(result.error, result.status ?? 400);
  revalidateRestockPaths();
  return jsonOk(result.data);
}

/** Delete a restock — a refund or return (owner only). Body is optional:
 * `{ sumber }` names where the refunded money goes. */
export async function DELETE(req: Request, { params }: Params) {
  const guard = await requireDevice(req, { role: "owner" });
  if (!guard.ok) return fromGuardFailure(guard);

  const { id: produkId, restockId } = await params;
  const body = await readJsonBody(req);
  const sumber =
    body && typeof body === "object" ? (body as Record<string, unknown>).sumber : undefined;

  const result = await deleteRestock({ restockId, produkId, sumber: readSumber(sumber) });
  if (!result.ok) return jsonError(result.error, result.status ?? 400);
  revalidateRestockPaths();
  return jsonOk(result.data);
}
