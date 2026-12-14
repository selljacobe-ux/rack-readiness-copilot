const MS_PER_DAY = 86400000;

export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  return new Date(d.getTime() + days * MS_PER_DAY).toISOString().slice(0, 10);
}

export function daysBetween(fromISO, toISO) {
  const a = Date.parse(fromISO + 'T00:00:00Z');
  const b = Date.parse(toISO + 'T00:00:00Z');
  return Math.round((b - a) / MS_PER_DAY);
}

// Seed program: six racks across three sites, four long-lead parts.
// Swap this out for a real extract; nothing else in the app assumes these values.
export const SEED = {
  id: 'NA-RI-FY27',
  name: 'North America Rack Integration FY27',
  owner: 'Program Management',
  asOf: '2026-12-14',
  racks: [
    { id: 'IAD-14-R01', site: 'IAD-14', due_date: '2027-01-15', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
    { id: 'IAD-14-R02', site: 'IAD-14', due_date: '2027-01-22', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
    { id: 'PDX-07-R01', site: 'PDX-07', due_date: '2027-02-05', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
    { id: 'PDX-07-R02', site: 'PDX-07', due_date: '2027-02-12', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
    { id: 'YYZ-03-R01', site: 'YYZ-03', due_date: '2027-03-05', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
    { id: 'YYZ-03-R02', site: 'YYZ-03', due_date: '2027-03-12', parts: ['GPU-TRAY-L10', 'CDU-42', 'PSU-3K', 'TOR-SW'] },
  ],
  materials: [
    { part: 'GPU-TRAY-L10', description: '8-GPU compute tray, L10 assembly', supplier: 'Meridian Compute', lead_time_days: 84, qty_per_rack: 8, on_hand: 12, in_transit: 14, promised_date: '2027-01-08' },
    { part: 'CDU-42', description: '42U coolant distribution unit', supplier: 'Northline Thermal', lead_time_days: 70, qty_per_rack: 2, on_hand: 3, in_transit: 5, promised_date: '2027-01-20' },
    { part: 'PSU-3K', description: '3 kW rack power shelf', supplier: 'Halvard Power', lead_time_days: 42, qty_per_rack: 6, on_hand: 12, in_transit: 18, promised_date: '2027-01-04' },
    { part: 'TOR-SW', description: 'Top-of-rack 400G switch', supplier: 'Meridian Compute', lead_time_days: 56, qty_per_rack: 2, on_hand: 2, in_transit: 6, promised_date: '2027-02-02' },
  ],
  suppliers: [
    { name: 'Meridian Compute', otd_pct: 82, avg_slip_days: 14 },
    { name: 'Northline Thermal', otd_pct: 91, avg_slip_days: 6 },
    { name: 'Halvard Power', otd_pct: 96, avg_slip_days: 3 },
  ],
};

// Deterministic readiness engine. Stock is allocated to racks in due-date order,
// on-hand first, then in-transit; anything left has to come from a new order at
// the part's current lead time.
export function assess(program, today) {
  const asOf = today || program.asOf;
  const materialByPart = new Map(program.materials.map((m) => [m.part, m]));
  const pool = new Map(
    program.materials.map((m) => [m.part, { on_hand: m.on_hand, in_transit: m.in_transit, promised: m.promised_date }]),
  );

  const racks = [...program.racks].sort((a, b) => a.due_date.localeCompare(b.due_date));
  const results = [];

  for (const rack of racks) {
    const lines = [];

    for (const part of rack.parts) {
      const material = materialByPart.get(part);
      if (!material) continue;
      const stock = pool.get(part);
      const need = material.qty_per_rack;

      const fromOnHand = Math.min(need, stock.on_hand);
      stock.on_hand -= fromOnHand;

      let remaining = need - fromOnHand;
      const fromTransit = Math.min(remaining, stock.in_transit);
      stock.in_transit -= fromTransit;
      remaining -= fromTransit;

      let status = 'ready';
      let eta = null;

      if (remaining > 0) {
        eta = addDays(asOf, material.lead_time_days);
        status = daysBetween(eta, rack.due_date) >= 0 ? 'at_risk' : 'late';
      } else if (fromTransit > 0) {
        eta = stock.promised || addDays(asOf, 14);
        if (daysBetween(eta, rack.due_date) < 0) status = 'at_risk';
      }

      lines.push({
        part,
        description: material.description,
        supplier: material.supplier,
        need,
        covered: fromOnHand + fromTransit,
        shortfall: remaining,
        eta,
        status,
        slip_days: eta ? Math.max(0, daysBetween(rack.due_date, eta)) : 0,
      });
    }

    const rank = { ready: 0, at_risk: 1, late: 2 };
    const worst = lines.reduce((acc, line) => (rank[line.status] > rank[acc] ? line.status : acc), 'ready');

    results.push({
      id: rack.id,
      site: rack.site,
      due_date: rack.due_date,
      status: worst,
      lines,
      slip_days: lines.length ? Math.max(0, ...lines.map((line) => line.slip_days)) : 0,
    });
  }

  const count = (status) => results.filter((rack) => rack.status === status).length;

  return {
    asOf,
    racks: results,
    summary: {
      racks: results.length,
      ready: count('ready'),
      at_risk: count('at_risk'),
      late: count('late'),
      parts_short: results.flatMap((rack) => rack.lines).filter((line) => line.shortfall > 0).length,
    },
  };
}

export function supplierRisk(program, assessment) {
  const byName = new Map(
    program.suppliers.map((s) => [s.name, { ...s, late_lines: 0, at_risk_lines: 0, racks: new Set() }]),
  );

  for (const rack of assessment.racks) {
    for (const line of rack.lines) {
      const supplier = byName.get(line.supplier);
      if (!supplier) continue;
      if (line.status === 'late') {
        supplier.late_lines += 1;
        supplier.racks.add(rack.id);
      } else if (line.status === 'at_risk') {
        supplier.at_risk_lines += 1;
        supplier.racks.add(rack.id);
      }
    }
  }

  return [...byName.values()]
    .map((supplier) => ({
      name: supplier.name,
      parts: program.materials.filter((m) => m.supplier === supplier.name).map((m) => m.part),
      otd_pct: supplier.otd_pct,
      avg_slip_days: supplier.avg_slip_days,
      late_lines: supplier.late_lines,
      at_risk_lines: supplier.at_risk_lines,
      racks_affected: supplier.racks.size,
      risk_score: Math.round((100 - supplier.otd_pct) * 1.5 + supplier.avg_slip_days * 2 + supplier.late_lines * 10 + supplier.at_risk_lines * 3),
    }))
    .sort((a, b) => b.risk_score - a.risk_score);
}
