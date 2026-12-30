import { db } from "./db";
import * as api from "./sislav";
import { parseSislavDate } from "./sislav";
import { fetchSalesFromWebApp, fetchStatusMap } from "./sislav-webapp";
import { syncDashboard } from "./sislav-dashboard";
import { startOfDay, subHours } from "date-fns";

// Retorna o midnight UTC correspondente ao dia de Brasília (UTC-3) do timestamp
export function brazilDayUTC(utcDate: Date): Date {
  const ms = utcDate.getTime() - 3 * 60 * 60 * 1000;
  const d  = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const LAUNDRY_BATCH = 3;
const CYCLE_BATCH   = 10;
const UPSERT_BATCH  = 5;

async function batch<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

export async function syncAll(): Promise<{
  newSales: number;
  newCycles: number;
  timing: Record<string, number>;
  errors: string[];
}> {
  const t0 = Date.now();
  const timing: Record<string, number> = {};
  const errors: string[] = [];

  await syncLaundries();
  timing.syncLaundries = Date.now() - t0;

  // Resumo da aba Dashboard do SisLav, que alimenta o Faturamento. Vem antes das vendas porque é
  // rápido e não pode ficar para trás quando a execução é cortada pelo limite de tempo.
  const t1 = Date.now();
  errors.push(...(await syncDashboard()));
  timing.syncDashboard = Date.now() - t1;

  const laundries = await db.laundry.findMany({
    where: { inactiveSince: null }, // unidades desativadas não são sincronizadas
    select: { id: true, organizationId: true, name: true },
  });

  // Sem nenhum sync de vendas registrado (primeira execução, ou depois de /api/sync/reset),
  // todas as unidades refazem a carga completa.
  const hasSyncedBefore = !!(await db.syncLog.findFirst({
    where: { entity: "sales", status: "success" },
  }));

  // Cada unidade retoma da sua própria última venda gravada. Antes havia uma marca única para a
  // rede (o último sucesso de qualquer unidade): quando uma execução era cortada no meio, as
  // unidades que ficavam de fora perdiam o intervalo, porque a seguinte só buscava dali em diante.
  const lastSaleRows = hasSyncedBefore
    ? await db.sale.groupBy({ by: ["laundryId"], _max: { date: true } })
    : [];
  const lastSaleByLaundry = new Map<string, Date>();
  for (const r of lastSaleRows) if (r._max.date) lastSaleByLaundry.set(r.laundryId, r._max.date);
  const laundriesWithSales = new Set(lastSaleByLaundry.keys());

  const t2 = Date.now();
  const salesBefore  = await db.sale.count();
  const cyclesBefore = await db.cycle.count();

  // Carga completa (unidade sem nenhuma venda no banco): uma por vez para não bater rate limit 429.
  // Incremental: paralelo é seguro (poucas páginas por unidade).
  const fullSyncLaundries = laundries.filter((l) => !laundriesWithSales.has(l.id));

  // O incremental começa pelas unidades mais atrasadas: se a execução for cortada, quem ficou de
  // fora entra na frente na próxima. Unidades sem venda há mais de 30 dias vão para o fim, porque
  // quase nunca têm novidade.
  const lastSaleMs = (id: string) => lastSaleByLaundry.get(id)!.getTime();
  const inactiveBefore = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const isInactive = (id: string) => lastSaleMs(id) < inactiveBefore;
  const incrSyncLaundries = laundries
    .filter((l) => laundriesWithSales.has(l.id))
    .sort(
      (a, b) =>
        Number(isInactive(a.id)) - Number(isInactive(b.id)) || lastSaleMs(a.id) - lastSaleMs(b.id),
    );

  await batch(fullSyncLaundries, 1, async (l) => {
    const err = await syncSalesWebApp(l.id, l.organizationId, laundriesWithSales, undefined);
    if (err) errors.push(`${l.name}: ${err}`);
  });
  await batch(incrSyncLaundries, LAUNDRY_BATCH, async (l) => {
    const since = subHours(lastSaleByLaundry.get(l.id)!, 1);
    const err = await syncSalesWebApp(l.id, l.organizationId, laundriesWithSales, since);
    if (err) errors.push(`${l.name}: ${err}`);
  });

  const newSales  = (await db.sale.count())  - salesBefore;
  const newCycles = (await db.cycle.count()) - cyclesBefore;
  timing.syncSales = Date.now() - t2;

  timing.total = Date.now() - t0;

  return { newSales, newCycles, timing, errors };
}

async function syncStatus(
  from: Date,
  to: Date,
  laundries: { id: string; organizationId: string; name: string }[],
  errors: string[]
) {
  const affectedLaundryIds = new Set<string>();

  // Processa uma lavanderia por vez — a conta web pode não ter acesso a todas as orgs
  for (const l of laundries) {
    try {
      const map = await fetchStatusMap(l.id, l.organizationId, from, to);
      if (map.size === 0) continue;

      const emUso = [...map.entries()].filter(([, v]) => v === "Em uso").map(([k]) => k);
      const concl = [...map.entries()].filter(([, v]) => v === "Concluído").map(([k]) => k);

      if (emUso.length > 0)
        await db.sale.updateMany({ where: { id: { in: emUso } }, data: { status: "Em uso" } });
      if (concl.length > 0)
        await db.sale.updateMany({ where: { id: { in: concl } }, data: { status: "Concluído" } });

      affectedLaundryIds.add(l.id);
    } catch (err: any) {
      // Não fatal por lavanderia: pode ser que a conta não tenha acesso a esta org
      errors.push(`syncStatus[${l.name}]: ${err.message}`);
    }
  }

  // Reconstrói ciclos apenas para as lavanderias com status atualizado
  const affected = laundries.filter((l) => affectedLaundryIds.has(l.id));
  await batch(affected, LAUNDRY_BATCH, async (l) => {
    await buildCyclesForLaundry(l.id, from);
  });
}

export async function syncLaundries() {
  try {
    const data = await api.getLaundries();
    await batch(data, 10, async (l) => {
      await db.laundry.upsert({
        where: { id: l.id },
        update: { name: l.name, organizationId: l.organizationId ?? "", ownerName: l.owner?.name ?? "", ownerEmail: l.owner?.email ?? "", ownerMobile: l.owner?.mobile ?? "", syncedAt: new Date() },
        create: {
          id: l.id,
          name: l.name,
          email: l.email ?? null,
          city: l.city ?? "",
          state: l.state ?? "",
          street: l.street ?? "",
          neighborhood: l.neighborhood ?? "",
          googleMapsURL: l.googleMapsURL ?? null,
          organizationId: l.organizationId ?? "",
          ownerName: l.owner?.name ?? "",
          ownerEmail: l.owner?.email ?? "",
          ownerMobile: l.owner?.mobile ?? "",
          createdAt: new Date(l.createdAt),
        },
      });
    });
    // Unidade desativada que a franquia voltou a listar volta a ser sincronizada. Se o acesso não
    // tiver voltado de verdade, os erros reaparecem no sync e no batimento.
    await db.laundry.updateMany({
      where: { id: { in: data.map((l: any) => l.id) }, inactiveSince: { not: null } },
      data: { inactiveSince: null, inactiveReason: null },
    });
    await db.syncLog.create({ data: { entity: "laundries", status: "success" } });
  } catch (err: any) {
    await db.syncLog.create({
      data: { entity: "laundries", status: "error", message: err.message },
    });
    throw err;
  }
}

function parseBirthDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
}

// Retorna string de erro em caso de falha, null em caso de sucesso
export async function syncSales(
  laundryId: string,
  orgId: string,
  laundriesWithSales: Set<string>,
  since?: Date
): Promise<string | null> {
  try {
    const effectiveSince = laundriesWithSales.has(laundryId) ? since : undefined;
    const allData = await api.getSales(laundryId, orgId, effectiveSince);
    const data = effectiveSince
      ? allData.filter((s: any) => parseSislavDate(s.date) >= effectiveSince)
      : allData;

    // Ignorar vendas sem cliente válido
    const validData = data.filter((s: any) => s.customer?.id);

    // Clientes primeiro (FK: customerLaundry e sale dependem de customer existir)
    await batch(validData, UPSERT_BATCH, async (s: any) => {
      await db.customer.upsert({
        where: { id: s.customer.id },
        update: {
          name: s.customer.name,
          email: s.customer.email ?? null,
          mobile: s.customer.mobile ?? null,
        },
        create: {
          id: s.customer.id,
          name: s.customer.name,
          email: s.customer.email ?? null,
          mobile: s.customer.mobile ?? null,
          document: s.customer.document ?? "",
          documentType: s.customer.documentType ?? "",
          birthDate: parseBirthDate(s.customer.birthDate),
        },
      });
    });

    // customerLaundry por pares únicos (evita race condition)
    const uniqueCustomerIds = [...new Set(validData.map((s: any) => s.customer.id as string))];
    for (const customerId of uniqueCustomerIds) {
      await db.customerLaundry.upsert({
        where: { customerId_laundryId: { customerId, laundryId } },
        update: {},
        create: { customerId, laundryId },
      });
    }

    // Sales em paralelo
    await batch(validData, UPSERT_BATCH, async (s: any) => {
      const machinesFromApi =
        Array.isArray(s.machines) && s.machines.length > 0 ? s.machines : undefined;
      await db.sale.upsert({
        where: { id: s.id },
        update: {
          // Atualiza machines apenas quando a API retornar valor não-vazio
          ...(machinesFromApi !== undefined && { machines: machinesFromApi }),
        },
        create: {
          id: s.id,
          laundryId,
          customerId: s.customer.id,
          customerName: s.customer.name ?? "",
          customerDoc: s.customer.document ?? "",
          customerEmail: s.customer.email ?? null,
          customerMobile: s.customer.mobile ?? null,
          customerBirthDate: parseBirthDate(s.customer.birthDate),
          documentType: s.customer.documentType ?? "",
          paidValue: s.paidValue ?? 0,
          totalValue: s.totalValue ?? 0,
          paymentMethod: s.paymentMethod ?? "",
          machineType: s.machineType ?? "",
          machines: Array.isArray(s.machines) ? s.machines : [],
          serviceType: s.serviceType ?? "",
          date: parseSislavDate(s.date),
        },
      });
    });

    // Ciclos construídos por lavanderia logo após as vendas — evita carregar todas as vendas em memória de uma vez
    await buildCyclesForLaundry(laundryId, effectiveSince);

    await db.syncLog.create({ data: { entity: "sales", status: "success" } });
    return null;
  } catch (err: any) {
    await db.syncLog.create({
      data: { entity: "sales", status: "error", message: err.message },
    });
    return err.message;
  }
}

// Reconstrói ciclos apenas para uma lavanderia, opcionalmente filtrando por data
export async function buildCyclesForLaundry(laundryId: string, since?: Date) {
  const sales = await db.sale.findMany({
    where: {
      laundryId,
      ...(since ? { date: { gte: startOfDay(since) } } : {}),
    },
  });

  const groupMap = new Map<string, typeof sales>();
  for (const s of sales) {
    const dayKey = brazilDayUTC(s.date).toISOString();
    const key = `${s.customerId}||${s.machineType}||${dayKey}`;
    if (!groupMap.has(key)) groupMap.set(key, []);
    groupMap.get(key)!.push(s);
  }

  await batch([...groupMap.values()], CYCLE_BATCH, async (rawSales) => {
    // Deduplica vendas com timestamp + valor + pagamento idênticos (bug de registro duplo no SisLav)
    const seen = new Set<string>();
    const daySales = rawSales.filter((s) => {
      const key = `${s.date.getTime()}|${s.paidValue}|${s.paymentMethod}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const { customerId, machineType } = daySales[0];
    const cycleDate   = brazilDayUTC(daySales[0].date);
    const allMachines = daySales.flatMap((s) => s.machines) as any;
    // Fallback: se machines[] vier vazio da API, conta 1 por venda (igual ao SisLav)
    const machinesCount = daySales.reduce((sum, s) => {
      const mc = (s.machines as any[]).length;
      return sum + (mc > 0 ? mc : 1);
    }, 0);
    // Ciclo "Em uso" se qualquer venda estiver em andamento; "" se nenhuma tem status
    const cycleStatus = daySales.some((s) => s.status === "Em uso")
      ? "Em uso"
      : daySales.some((s) => s.status === "Concluído")
      ? "Concluído"
      : "";

    await db.cycle.upsert({
      where: {
        laundryId_customerId_machineType_cycleDate: {
          laundryId,
          customerId,
          machineType,
          cycleDate,
        },
      },
      update: {
        machinesUsed:   allMachines,
        machinesCount,
        totalPaidValue: daySales.reduce((a, s) => a + s.paidValue, 0),
        totalValue:     daySales.reduce((a, s) => a + s.totalValue, 0),
        salesCount:     daySales.length,
        status:         cycleStatus,
        syncedAt:       new Date(),
      },
      create: {
        laundryId,
        customerId,
        machineType,
        cycleDate,
        machinesUsed:   allMachines,
        machinesCount,
        totalPaidValue: daySales.reduce((a, s) => a + s.paidValue, 0),
        totalValue:     daySales.reduce((a, s) => a + s.totalValue, 0),
        salesCount:     daySales.length,
        paymentMethod:  daySales[0].paymentMethod,
        status:         cycleStatus,
      },
    });
  });
}

/**
 * Sincroniza vendas de uma lavanderia via web app do SisLav.
 * Substitui syncSales + syncStatus: já obtém status, paidAmount e totalAmount corretos.
 * Em caso de falha (ex: org sem acesso), faz fallback para o backend API.
 */
export async function syncSalesWebApp(
  laundryId: string,
  orgId: string,
  laundriesWithSales: Set<string>,
  since?: Date,
): Promise<string | null> {
  try {
    const effectiveSince = laundriesWithSales.has(laundryId) ? since : undefined;
    const allData = await fetchSalesFromWebApp(laundryId, orgId, effectiveSince);

    // Da venda mais antiga para a mais nova: se a execução for interrompida no meio, o que já foi
    // gravado é contíguo, e a próxima retoma da última venda gravada sem deixar buraco.
    const validData = allData
      .filter((s) => s.customer?.id)
      .sort((a, b) => a.date.getTime() - b.date.getTime());

    // Clientes
    await batch(validData, UPSERT_BATCH, async (s) => {
      await db.customer.upsert({
        where: { id: s.customer.id },
        update: {
          name:   s.customer.name,
          email:  s.customer.email  ?? null,
          mobile: s.customer.phone  ?? null,
        },
        create: {
          id:           s.customer.id,
          name:         s.customer.name,
          email:        s.customer.email  ?? null,
          mobile:       s.customer.phone  ?? null,
          document:     s.customer.cpf?.replace(/\D/g, "") ?? "",
          documentType: s.customer.cpf ? "CPF" : "",
          birthDate:    null,
        },
      });
    });

    // CustomerLaundry
    const uniqueCustomerIds = [...new Set(validData.map((s) => s.customer.id))];
    for (const customerId of uniqueCustomerIds) {
      await db.customerLaundry.upsert({
        where: { customerId_laundryId: { customerId, laundryId } },
        update: {},
        create: { customerId, laundryId },
      });
    }

    // Sales (upsert: atualiza status + valores se a venda já existir)
    await batch(validData, UPSERT_BATCH, async (s) => {
      const machinesFromApi = s.machines.length > 0 ? s.machines : undefined;
      await db.sale.upsert({
        where: { id: s.id },
        update: {
          status:        s.status,
          paidValue:     s.paidValue,
          totalValue:    s.totalValue,
          paymentMethod: s.paymentMethod,
          machineType:   s.machineType,
          serviceType:   s.serviceType,
          ...(machinesFromApi && { machines: machinesFromApi }),
        },
        create: {
          id:                s.id,
          laundryId,
          customerId:        s.customer.id,
          customerName:      s.customer.name,
          customerDoc:       s.customer.cpf?.replace(/\D/g, "") ?? "",
          customerEmail:     s.customer.email  ?? null,
          customerMobile:    s.customer.phone  ?? null,
          customerBirthDate: null,
          documentType:      s.customer.cpf ? "CPF" : "",
          paidValue:         s.paidValue,
          totalValue:        s.totalValue,
          paymentMethod:     s.paymentMethod,
          machineType:       s.machineType,
          machines:          s.machines,
          serviceType:       s.serviceType,
          status:            s.status,
          date:              s.date,
        },
      });
    });

    // Só reconstrói ciclos se houve dados para processar — evita rebuild completo em unidades inativas
    if (validData.length > 0) {
      await buildCyclesForLaundry(laundryId, effectiveSince);
    }
    await db.syncLog.create({ data: { entity: "sales", status: "success" } });
    return null;
  } catch (err: any) {
    // Fallback: tenta backend API se web app falhar (ex: org sem acesso)
    const fallbackErr = await syncSales(laundryId, orgId, laundriesWithSales, since);
    if (fallbackErr) {
      await db.syncLog.create({
        data: { entity: "sales", status: "error", message: `webapp: ${err.message} | api: ${fallbackErr}` },
      });
      return `webapp: ${err.message}`;
    }
    return null;
  }
}

// Mantido para compatibilidade com imports externos (ex: api/sync/test)
export async function buildCycles(since?: Date) {
  const laundries = await db.laundry.findMany({ select: { id: true } });
  for (const l of laundries) {
    await buildCyclesForLaundry(l.id, since);
  }
  await db.syncLog.create({ data: { entity: "cycles", status: "success" } });
}
