import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { parseIntField } from "@/lib/parse";
import { parseDateOnlyJakarta } from "@/lib/date";
import {
  kasRestock,
  kasRestockKoreksi,
  pembagianBeli,
  type SumberDana,
} from "@/lib/services/kas";
import { ok, fail, type ServiceResult, type Actor, WEB_ACTOR } from "@/lib/services/types";

export type RestockInput = {
  produkId: string;
  qty: unknown;
  hargaBeli: unknown;
  tanggal: string;
  /** How the purchase was paid (Rekening/Tunai split). Optional: clients that
   * predate pockets omit it and the purchase just carries no pocket. */
  sumber?: SumberDana;
};

/**
 * Records a stock-in event and rolls it into Produk.hargaModal as a weighted
 * average: (stokLama * hargaModalLama + qty * hargaBeli) / (stokLama + qty).
 * The Restock row is kept purely as an audit trail — hargaModal is always the
 * derived, current number; nothing re-reads Restock rows to compute it.
 */
export async function restockProduk(
  input: RestockInput,
  _actor: Actor = WEB_ACTOR
): Promise<ServiceResult<{ id: string }>> {
  const produkId = input.produkId;
  const qty = parseIntField(input.qty);
  const hargaBeli = parseIntField(input.hargaBeli);
  const tanggalStr = input.tanggal;

  if (!produkId) return fail("Produk tidak ditemukan.", 404);
  if (qty === null) return fail("Jumlah masuk harus lebih dari 0.");
  if (hargaBeli === null) return fail("Harga beli harus lebih dari 0.");

  const tanggal = tanggalStr ? parseDateOnlyJakarta(tanggalStr, "start") : new Date();
  if (Number.isNaN(tanggal.getTime())) return fail("Tanggal tidak valid.");

  const produk = await prisma.produk.findUnique({
    where: { id: produkId },
    select: { id: true, nama: true },
  });
  if (!produk) return fail("Produk tidak ditemukan.", 404);

  // Validated before the transaction so a bad split changes nothing.
  const pembagian = pembagianBeli(qty * hargaBeli, input.sumber);
  if (!pembagian.ok) return fail(pembagian.error);

  // One atomic UPDATE: Postgres evaluates every SET expression against the
  // row's values *before* this statement, so the weighted average and the
  // increment both see the same, current stok. Reading stok first and
  // writing an absolute value back would drop any order placed in between
  // (its decrement overwritten by the stale stok + qty).
  const restock = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE "Produk"
      SET "hargaModal" = ROUND(("stok"::numeric * "hargaModal" + ${qty}::numeric * ${hargaBeli}) / ("stok" + ${qty})),
          "stok" = "stok" + ${qty},
          "updatedAt" = now()
      WHERE "id" = ${produkId}`;
    await kasRestock(tx, {
      nama: produk.nama,
      qty,
      hargaBeli,
      tanggal,
      pembagian: pembagian.data,
    });
    return tx.restock.create({
      data: { produkId, qty, hargaBeli, tanggal },
    });
  });

  return ok({ id: restock.id });
}

export type UpdateRestockInput = {
  restockId: string;
  /** When set, the restock must belong to this produk (the API route's URL). */
  produkId?: string;
  qty: unknown;
  hargaBeli: unknown;
  tanggal: string;
  /** Where the extra money came from, or went back to, when the total
   * changes. Only read if the purchase total differs from before. */
  sumber?: SumberDana;
};

const STOK_KURANG =
  "Stok saat ini tidak cukup untuk mengubah restock ini — sebagian barangnya sudah terjual.";

/**
 * Takes a restock's effect back out of the produk: stok drops by its qty and
 * hargaModal is un-averaged, i.e. the weighted-average formula of
 * restockProduk run in reverse: (stok*hm - qty*hargaBeli) / (stok - qty).
 * One atomic UPDATE, guarded by `stok >= qty`, so stok can never go negative
 * and a concurrent order can't be overwritten; returns false when the guard
 * rejects it. If nothing is left on the shelf the average has no basis to be
 * recomputed from, so hargaModal is left as it is.
 */
async function cabutRestock(
  tx: Prisma.TransactionClient,
  produkId: string,
  qty: number,
  hargaBeli: number
): Promise<boolean> {
  const n = await tx.$executeRaw`
    UPDATE "Produk"
    SET "hargaModal" = CASE
          WHEN "stok" - ${qty} > 0
          THEN GREATEST(0, ROUND(("stok"::numeric * "hargaModal" - ${qty}::numeric * ${hargaBeli}) / ("stok" - ${qty})))
          ELSE "hargaModal"
        END,
        "stok" = "stok" - ${qty},
        "updatedAt" = now()
    WHERE "id" = ${produkId} AND "stok" >= ${qty}`;
  return n === 1;
}

/**
 * Edits a restock (qty, harga beli, tanggal): the old batch is taken back out
 * of stok/hargaModal and the new one averaged in. Money (Keuangan) moves only
 * by the difference in the purchase total, as a new correction row.
 */
export async function updateRestock(
  input: UpdateRestockInput,
  _actor: Actor = WEB_ACTOR
): Promise<ServiceResult<{ id: string }>> {
  const qty = parseIntField(input.qty);
  const hargaBeli = parseIntField(input.hargaBeli);
  if (qty === null) return fail("Jumlah masuk harus lebih dari 0.");
  if (hargaBeli === null) return fail("Harga beli harus lebih dari 0.");

  const tanggal = input.tanggal ? parseDateOnlyJakarta(input.tanggal, "start") : null;
  if (tanggal && Number.isNaN(tanggal.getTime())) return fail("Tanggal tidak valid.");

  const lama = await prisma.restock.findUnique({
    where: { id: input.restockId },
    include: { produk: { select: { nama: true } } },
  });
  if (!lama || (input.produkId && lama.produkId !== input.produkId)) {
    return fail("Restock tidak ditemukan.", 404);
  }

  const selisih = lama.qty * lama.hargaBeli - qty * hargaBeli;
  // Validated before the transaction so a bad split changes nothing.
  const pembagian = pembagianBeli(Math.abs(selisih), input.sumber);
  if (!pembagian.ok) return fail(pembagian.error);

  const berubah = qty !== lama.qty || hargaBeli !== lama.hargaBeli;

  const hasil = await prisma.$transaction(async (tx) => {
    if (berubah) {
      if (!(await cabutRestock(tx, lama.produkId, lama.qty, lama.hargaBeli))) return false;
      await tx.$executeRaw`
        UPDATE "Produk"
        SET "hargaModal" = ROUND(("stok"::numeric * "hargaModal" + ${qty}::numeric * ${hargaBeli}) / ("stok" + ${qty})),
            "stok" = "stok" + ${qty},
            "updatedAt" = now()
        WHERE "id" = ${lama.produkId}`;
      await kasRestockKoreksi(tx, {
        selisih,
        pembagian: pembagian.data,
        catatan: `Koreksi restock ${lama.produk.nama} ×${lama.qty} → ×${qty}`,
      });
    }
    await tx.restock.update({
      where: { id: lama.id },
      data: { qty, hargaBeli, ...(tanggal ? { tanggal } : {}) },
    });
    return true;
  });
  if (!hasil) return fail(STOK_KURANG);

  return ok({ id: lama.id });
}

/**
 * Deletes a restock (a refund or return to the supplier): its qty leaves
 * stok, hargaModal is un-averaged, and the purchase total comes back to the
 * pocket the owner names as a new "restock_refund" row in Keuangan.
 */
export async function deleteRestock(
  input: { restockId: string; produkId?: string; sumber?: SumberDana },
  _actor: Actor = WEB_ACTOR
): Promise<ServiceResult<{ id: string }>> {
  const lama = await prisma.restock.findUnique({
    where: { id: input.restockId },
    include: { produk: { select: { nama: true } } },
  });
  if (!lama || (input.produkId && lama.produkId !== input.produkId)) {
    return fail("Restock tidak ditemukan.", 404);
  }

  const total = lama.qty * lama.hargaBeli;
  const pembagian = pembagianBeli(total, input.sumber);
  if (!pembagian.ok) return fail(pembagian.error);

  const hasil = await prisma.$transaction(async (tx) => {
    if (!(await cabutRestock(tx, lama.produkId, lama.qty, lama.hargaBeli))) return false;
    await kasRestockKoreksi(tx, {
      selisih: total,
      pembagian: pembagian.data,
      catatan: `Refund restock ${lama.produk.nama} ×${lama.qty}`,
    });
    await tx.restock.delete({ where: { id: lama.id } });
    return true;
  });
  if (!hasil) return fail(STOK_KURANG.replace("mengubah", "menghapus"));

  return ok({ id: lama.id });
}
