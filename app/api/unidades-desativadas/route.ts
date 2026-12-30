import { NextResponse } from "next/server";
import { db } from "@/lib/db";

// Unidades desativadas (o SisLav deixou de devolver dados delas). Só leitura; exige login (proxy.ts).
// A tela mostra um aviso com esta lista.
export async function GET() {
  const units = await db.laundry.findMany({
    where: { inactiveSince: { not: null } },
    select: { name: true, inactiveSince: true, inactiveReason: true },
    orderBy: { name: "asc" },
  });

  return NextResponse.json({
    units: units.map((u) => ({
      name: u.name.trim(),
      since: u.inactiveSince!.toISOString(),
      reason: u.inactiveReason,
    })),
  });
}
