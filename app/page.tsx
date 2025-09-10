'use client';

import React, { useMemo, useState, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend, CartesianGrid, BarChart, Bar, Cell, ReferenceArea } from "recharts";
import { Plus, Trash2, Download } from "lucide-react";

// ========= Helpers =========
function formatCurrencySEK(n: number): string {
  const parts = Math.max(0, n).toFixed(0).split(".");
  const x = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${x} kr`;
}
function monthlyRate(annualPct: number) { const annual = annualPct / 100; return Math.pow(1 + annual, 1 / 12) - 1; }
function clamp(n: number, min: number, max: number) { return Math.max(min, Math.min(max, n)); }

// ========= Types =========
type PlanBlock = { id: string; startAge: number; endAge: number; monthly: number };
type Withdrawal = { id: string; age: number; amount: number; label: string };
type RecurringWithdrawal = { id: string; startAge: number; endAge: number; amountPerMonth: number; label: string };

// Lightweight helper types for Recharts payloads (defined early so they're available everywhere)
type ChartPointPayload = { [key: string]: unknown; market?: number; savings?: number; withdrawAmount?: number; withdrawLabel?: string };


// ========= Plan helpers =========
function makeDefaultPlan(startAge: number, horizonYears: number, baseMonthly = 3000): PlanBlock[] {
  const endAge = startAge + horizonYears;
  const blocks: PlanBlock[] = [];
  for (let a = startAge; a < endAge; a += 5) {
    blocks.push({ id: `${a}-${Math.min(a + 5, endAge)}`, startAge: a, endAge: Math.min(a + 5, endAge), monthly: baseMonthly });
  }
  return blocks;
}

function normalizePlan(plan: PlanBlock[], startAge: number, horizonYears: number, mergeAdjacent = true): PlanBlock[] {
  const endAge = startAge + horizonYears;
  const sorted = [...plan]
    .map(b => ({ ...b, startAge: Math.max(startAge, Math.floor(b.startAge)), endAge: Math.min(endAge, Math.ceil(b.endAge)) }))
    .filter(b => b.endAge > b.startAge)
    .sort((a, b) => a.startAge - b.startAge);

  const out: PlanBlock[] = [];
  let cursor = startAge;
  let lastMonthly = sorted.length ? sorted[0].monthly : 3000;

  for (const b of sorted) {
    if (cursor < b.startAge) {
      out.push({ id: `${cursor}-${b.startAge}`, startAge: cursor, endAge: b.startAge, monthly: lastMonthly });
      cursor = b.startAge;
    }
    const segStart = Math.max(cursor, b.startAge);
    const segEnd = Math.min(endAge, b.endAge);
    if (segEnd > segStart) {
      out.push({ id: `${segStart}-${segEnd}`, startAge: segStart, endAge: segEnd, monthly: b.monthly });
      cursor = segEnd;
      lastMonthly = b.monthly;
    }
    if (cursor >= endAge) break;
  }
  if (cursor < endAge) out.push({ id: `${cursor}-${endAge}`, startAge: cursor, endAge, monthly: lastMonthly });

  if (!mergeAdjacent) return out;

  const merged: PlanBlock[] = [];
  for (const b of out) {
    const last = merged[merged.length - 1];
    if (last && last.monthly === b.monthly && last.endAge === b.startAge) {
      last.endAge = b.endAge; last.id = `${last.startAge}-${last.endAge}`;
    } else merged.push({ ...b });
  }
  return merged;
}

// ========= Pure simulation =========
function runSimulation(params: {
  startAge: number;
  horizonYears: number;
  initialCapital: number;
  annualReturnPct: number;
  savingsAnnualPct: number;
  adjustForInflation: boolean;
  inflationPct: number;
  plan: PlanBlock[];
  withdrawals: Withdrawal[];
  recurrings: RecurringWithdrawal[];
  withdrawalRatePct: number;
  goalMonthlyIncome: number;
}) {
  const {
    startAge, horizonYears, initialCapital, annualReturnPct, savingsAnnualPct,
    adjustForInflation, inflationPct, plan, withdrawals, recurrings,
    withdrawalRatePct, goalMonthlyIncome,
  } = params;

  const months = Math.max(0, Math.round(horizonYears * 12));
  const rMarket = monthlyRate(annualReturnPct);
  const rSavings = monthlyRate(savingsAnnualPct);
  const rInfl = monthlyRate(adjustForInflation ? inflationPct : 0);

  let market = Math.max(0, initialCapital);
  let savings = Math.max(0, initialCapital);

  type Point = { age: number; market: number; savings: number; withdrawAmount?: number; withdrawLabel?: string };
  const points: Point[] = [];
  const yearlyRows: Array<{ year: number; age: number; market: number; savings: number }> = [];

  // One-off withdrawals per month
  const monthOneOff = new Map<number, { amount: number; label: string }>();
  const monthOneOffList = new Map<number, Array<{ amount: number; label: string }>>();
  withdrawals.forEach(w => {
    const m = Math.round((Number(w.age) - startAge) * 12);
    if (!Number.isFinite(m) || m < 0 || m > months) return;
    const prev = monthOneOff.get(m)?.amount || 0;
    const label = (w.label || '').trim() || 'Uttag';
    monthOneOff.set(m, { amount: prev + Math.max(0, Number(w.amount)), label });
    const arr = monthOneOffList.get(m) || [];
    arr.push({ amount: Math.max(0, Number(w.amount)), label });
    monthOneOffList.set(m, arr);
  });

  // Recurring ranges (month indices)
  const recurringRanges = recurrings.map(r => ({
    m1: Math.max(0, Math.round((Number(r.startAge) - startAge) * 12)),
    m2: Math.min(months, Math.round((Number(r.endAge) - startAge) * 12)),
    amount: Math.max(0, Number(r.amountPerMonth)),
  })).filter(x => x.m2 > x.m1 && x.amount > 0);

  for (let m = 0; m <= months; m++) {
    const age = startAge + m / 12;
    const block = plan.find(b => age >= b.startAge && age < b.endAge) || plan[plan.length - 1];
    const contrib = block ? Math.max(0, Number(block.monthly)) : 0;

    const one = monthOneOff.get(m);
    const oneAmt = one?.amount || 0;
    const oneLbl = (() => {
      const list = monthOneOffList.get(m);
      if (!list || list.length === 0) return '';
      return list.length === 1 ? list[0].label : 'Flera uttag';
    })();

    let recAmt = 0;
    for (const rr of recurringRanges) if (m >= rr.m1 && m < rr.m2) recAmt += rr.amount;

    const totalW = oneAmt + recAmt;

    market = Math.max(0, (market + contrib) - totalW);
    savings = Math.max(0, (savings + contrib) - totalW);

    market *= (1 + rMarket);
    savings *= (1 + rSavings);

    if (adjustForInflation) { market /= (1 + rInfl); savings /= (1 + rInfl); }

    points.push({ age, market, savings, withdrawAmount: oneAmt, withdrawLabel: oneLbl });

    if (m % 12 === 0) yearlyRows.push({ year: m / 12, age: Math.round(age), market, savings });
  }

  const wr = withdrawalRatePct / 100;
  const table = yearlyRows.map(r => ({
    age: r.age,
    marketMonthly: (r.market * wr) / 12,
    savingsMonthly: (r.savings * wr) / 12,
    market: r.market,
    savings: r.savings,
    year: r.year,
  }));
  const firstGoalIndex = table.findIndex(r => r.marketMonthly >= goalMonthlyIncome);
  const recurringAreas = recurrings.map(r => ({ x1: Number(r.startAge), x2: Number(r.endAge) })).filter(a => a.x2 > a.x1);

  const maxLine = points.reduce((m, p) => Math.max(m, p.market, p.savings), 0);
  const yMax = Math.ceil((maxLine * 1.1) / 1000) * 1000 || 0;

  return { series: points, withdrawalTable: table, firstGoalIndex, recurringAreas, yMax };
}

// ========= Component =========
export default function InvestmentGrowthSimulator() {
  const [startAge, setStartAge] = useState(30);
  const [horizonYears, setHorizonYears] = useState(35);
  const [initialCapital, setInitialCapital] = useState(100000);
  const [annualReturnPct, setAnnualReturnPct] = useState(7);
  const [savingsAnnualPct, setSavingsAnnualPct] = useState(1.5);
  const [withdrawalRatePct, setWithdrawalRatePct] = useState(3.5);
  const [inflationPct, setInflationPct] = useState(2.0);
  const [adjustForInflation, setAdjustForInflation] = useState(false);
  const [goalMonthlyIncome, setGoalMonthlyIncome] = useState(30000);

  // Easter egg
  const cheekyMsg = useMemo(() => {
    const v = Number(initialCapital) || 0;
    if (v > 10_000_000) return "You wish...";
    if (v > 5_000_000) return "Det är fult att ljuga";
    if (v > 2_000_000) return "Damn! You risch";
    if (v > 1_000_000) return "Har du verkligen såhär mycket pengar?";
    return "";
  }, [initialCapital]);

  // Plan + withdrawals state
  const [plan, setPlan] = useState<PlanBlock[]>(makeDefaultPlan(startAge, horizonYears, 3000));
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [recurrings, setRecurrings] = useState<RecurringWithdrawal[]>([]);

  function getMonthlyForAge(age: number): number {
    const b = plan.find(x => age >= x.startAge && age < x.endAge);
    if (b) return b.monthly; if (plan.length) return plan[plan.length - 1].monthly; return 3000;
  }

  useEffect(() => {
    const rebuilt = makeDefaultPlan(startAge, horizonYears, 3000).map(b => ({ ...b, monthly: getMonthlyForAge(b.startAge) }));
    setPlan(normalizePlan(rebuilt, startAge, horizonYears, true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startAge, horizonYears]);

  function updateBlock(id: string, monthly: number) {
    const next = plan.map(b => b.id === id ? { ...b, monthly } : b);
    setPlan(normalizePlan(next, startAge, horizonYears, true));
  }
  function addBlockAfter(index: number) {
    const b = plan[index]; const span = b.endAge - b.startAge; if (span < 2) return;
    const mid = b.startAge + Math.floor(span / 2);
    const first: PlanBlock = { id: `${b.startAge}-${mid}`, startAge: b.startAge, endAge: mid, monthly: b.monthly };
    const second: PlanBlock = { id: `${mid}-${b.endAge}`, startAge: mid, endAge: b.endAge, monthly: b.monthly };
    const next = [...plan.slice(0, index), first, second, ...plan.slice(index + 1)];
    setPlan(normalizePlan(next, startAge, horizonYears, false)); // don't merge to keep split visible
  }
  function removeBlock(index: number) {
    if (plan.length <= 1) return; const next = [...plan]; next.splice(index, 1); setPlan(normalizePlan(next, startAge, horizonYears, true));
  }

  function addWithdrawal() { setWithdrawals(ws => [...ws, { id: Math.random().toString(36).slice(2), age: startAge, amount: 50000, label: "" }]); }
  function updateWithdrawal<K extends keyof Withdrawal>(id: string, field: K, value: Withdrawal[K]) { setWithdrawals(ws => ws.map(w => w.id === id ? ({ ...w, [field]: value } as Withdrawal) : w)); }
  function removeWithdrawal(id: string) { setWithdrawals(ws => ws.filter(w => w.id !== id)); }

  function addRecurring() { setRecurrings(rs => [...rs, { id: Math.random().toString(36).slice(2), startAge, endAge: startAge + 2, amountPerMonth: 3000, label: "" }]); }
  function updateRecurring<K extends keyof RecurringWithdrawal>(id: string, field: K, value: RecurringWithdrawal[K]) { setRecurrings(rs => rs.map(r => r.id === id ? ({ ...r, [field]: value } as RecurringWithdrawal) : r)); }
  function removeRecurring(id: string) { setRecurrings(rs => rs.filter(r => r.id !== id)); }

  // Simulation
  const { series, withdrawalTable, firstGoalIndex, recurringAreas, yMax } = useMemo(() => runSimulation({
    startAge, horizonYears, initialCapital, annualReturnPct, savingsAnnualPct,
    adjustForInflation, inflationPct, plan, withdrawals, recurrings,
    withdrawalRatePct, goalMonthlyIncome,
  }), [startAge, horizonYears, initialCapital, annualReturnPct, savingsAnnualPct, adjustForInflation, inflationPct, plan, withdrawals, recurrings, withdrawalRatePct, goalMonthlyIncome]);

  // Stable age ticks for X-axis
  const ageTicks = useMemo(() => {
    const start = Math.floor(startAge);
    const end = Math.floor(startAge + horizonYears);
    const maxTicks = 8;
    const span = Math.max(1, end - start);
    const step = Math.max(1, Math.round(span / maxTicks));
    const arr: number[] = []; for (let a = start; a <= end; a += step) arr.push(a); if (arr[arr.length - 1] !== end) arr.push(end); return arr;
  }, [startAge, horizonYears]);

      // Custom dots + tooltip (no `any`, use Record<string, unknown> and runtime checks)
  const WithdrawDot = (props: { cx?: number; cy?: number; payload?: Record<string, unknown> }) => {
    const { cx, cy, payload } = props;
    if (!payload) return null;
    const pRec = payload as Record<string, unknown>;
    const withdrawAmt = typeof pRec['withdrawAmount'] === 'number' ? (pRec['withdrawAmount'] as number) : 0;
    if (!withdrawAmt) return null;
    return <circle cx={cx} cy={cy} r={4} fill="#ef4444" stroke="#fff" strokeWidth={1} />;
  };

  const WithdrawActiveDot = (props: { cx?: number; cy?: number; payload?: Record<string, unknown> }) => {
    const { cx, cy, payload } = props;
    if (!payload) return null;
    const pRec = payload as Record<string, unknown>;
    const withdrawAmt = typeof pRec['withdrawAmount'] === 'number' ? (pRec['withdrawAmount'] as number) : 0;
    if (!withdrawAmt) return null;
    return (
      <g>
        <circle cx={cx} cy={cy} r={5} fill="#ef4444" />
        <circle cx={cx} cy={cy} r={7} fill="none" stroke="#ef4444" strokeWidth={2} opacity={0.5} />
      </g>
    );
  };

  const WealthTooltip = ({ active, payload, label }: { active?: boolean; payload?: Array<{ dataKey?: string; payload?: Record<string, unknown> }>; label?: string | number }) => {
    if (!active || !payload || !payload.length) return null;
    const found = payload.find((it) => it.dataKey === 'market');
    const p = (found && found.payload) ?? (payload[0] && payload[0].payload) ?? {};
    const pRec = p as Record<string, unknown>;
    const marketVal = typeof pRec['market'] === 'number' ? (pRec['market'] as number) : 0;
    const savingsVal = typeof pRec['savings'] === 'number' ? (pRec['savings'] as number) : 0;
    const withdrawAmt = typeof pRec['withdrawAmount'] === 'number' ? (pRec['withdrawAmount'] as number) : 0;
    const withdrawLabel = typeof pRec['withdrawLabel'] === 'string' ? (pRec['withdrawLabel'] as string) : '';

    return (
      <div className="bg-white/95 border rounded-md shadow-sm p-2 text-sm">
        <div className="font-medium">Ålder: {Math.round(Number(label))}</div>
        <div>Börs: {formatCurrencySEK(marketVal)}</div>
        <div>Sparkonto: {formatCurrencySEK(savingsVal)}</div>
        {withdrawAmt ? (<div className="mt-1 text-red-600">Uttag: {formatCurrencySEK(withdrawAmt)}{withdrawLabel ? ` (${withdrawLabel})` : ''}</div>) : null}
      </div>
    );
  };



  function downloadCSV() {
    const header = [
      "Year","Age","Wealth_Market_SEK","Wealth_Savings_SEK",
      `Monthly_${withdrawalRatePct}pct_Market`, `Monthly_${withdrawalRatePct}pct_Savings`
    ];
    const rows = withdrawalTable.map(r => [r.year, r.age, Math.round(r.market), Math.round(r.savings), Math.round(r.marketMonthly), Math.round(r.savingsMonthly)]);
    const csv = [header.join(","), ...rows.map(r => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'simulering.csv'; a.click(); URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen w-full bg-gradient-to-b from-emerald-50 via-lime-50 to-white p-4 sm:p-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <header className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="inline-flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1 text-emerald-700 text-sm">💹 Börs • 💰 Cash</div>
            <h1 className="text-3xl font-semibold tracking-tight bg-gradient-to-r from-emerald-700 to-lime-600 bg-clip-text text-transparent">Ränta‑på‑ränta‑kalkylator</h1>
            <p className="text-slate-600">Planera månadssparande i 5‑årsblock, lägg till uttag (engång & återkommande), jämför börs vs. sparkonto, och se mållön.</p>
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={downloadCSV} variant="outline"><Download className="mr-2 h-4 w-4"/>Exportera CSV</Button>
          </div>
        </header>

        {/* Inputs */}
        <Card className="shadow-sm">
          <CardHeader><CardTitle>Antaganden & Tidshorisont</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-1 gap-6 md:grid-cols-3">
            <div className="space-y-2"><Label>Startålder</Label><Input type="number" value={startAge} onChange={e => setStartAge(clamp(Number(e.target.value), 0, 100))} /></div>
            <div className="space-y-2"><Label>Horisont (år)</Label><Input type="number" value={horizonYears} onChange={e => setHorizonYears(clamp(Number(e.target.value), 1, 70))} /></div>
            <div className="space-y-2">
              <Label>Initialt kapital (SEK)</Label>
              <div className="flex items-center gap-3">
                <Input type="number" value={initialCapital} onChange={e => setInitialCapital(Math.max(0, Number(e.target.value)))} />
                {cheekyMsg && (<span className="hidden sm:inline-flex text-xs sm:text-sm font-medium px-2 py-1 rounded-md bg-amber-100 text-amber-800 whitespace-nowrap">{cheekyMsg}</span>)}
              </div>
            </div>

            <div className="space-y-2">
              <Label>Förväntad årlig avkastning (börs)</Label>
              <div className="flex items-center gap-3"><Slider value={[annualReturnPct]} min={-10} max={20} step={0.1} onValueChange={v => setAnnualReturnPct(v[0])} className="w-2/3"/><Input className="w-1/3" type="number" value={annualReturnPct} step={0.1} onChange={e => setAnnualReturnPct(Number(e.target.value))} /></div>
            </div>

            <div className="space-y-2">
              <Label>Årlig ränta (sparkonto)</Label>
              <div className="flex items-center gap-3"><Slider value={[savingsAnnualPct]} min={0} max={10} step={0.1} onValueChange={v => setSavingsAnnualPct(v[0])} className="w-2/3"/><Input className="w-1/3" type="number" value={savingsAnnualPct} step={0.1} onChange={e => setSavingsAnnualPct(Number(e.target.value))} /></div>
            </div>

            <div className="space-y-2"><Label>Uttagsnivå per år (%)</Label><div className="flex items-center gap-3"><Slider value={[withdrawalRatePct]} min={0} max={10} step={0.1} onValueChange={v => setWithdrawalRatePct(v[0])} className="w-2/3"/><Input className="w-1/3" type="number" value={withdrawalRatePct} step={0.1} onChange={e => setWithdrawalRatePct(Number(e.target.value))} /></div></div>

            <div className="space-y-2"><Label>Mållön (SEK/mån vid pension)</Label><Input type="number" value={goalMonthlyIncome} onChange={e => setGoalMonthlyIncome(Math.max(0, Number(e.target.value)))} /></div>

            <div className="space-y-2 md:col-span-3">
              <div className="flex items-center gap-4">
                <div className="flex items-center gap-2"><input id="infl" type="checkbox" className="h-4 w-4" checked={adjustForInflation} onChange={e => setAdjustForInflation(e.target.checked)} /><Label htmlFor="infl">Visa i reala SEK (inflationsjustera)</Label></div>
                <div className="flex items-center gap-3"><Label>Inflation (år %)</Label><Input className="w-24" type="number" value={inflationPct} step={0.1} onChange={e => setInflationPct(Math.max(0, Number(e.target.value)))} /></div>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Savings plan */}
        <Card className="shadow-sm">
          <CardHeader><CardTitle>Månadssparande (5‑årsintervall som standard)</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            {plan.map((b, idx) => (
              <div key={b.id} className="grid grid-cols-1 items-end gap-4 sm:grid-cols-6">
                <div className="sm:col-span-2"><Label>Ålder</Label><div className="text-sm text-slate-600">{b.startAge}–{b.endAge - 1}</div></div>
                <div className="sm:col-span-3"><Label>Månadsspar (SEK/mån)</Label><Input type="number" value={b.monthly} onChange={e => updateBlock(b.id, Math.max(0, Number(e.target.value)))} /></div>
                <div className="flex gap-2"><Button type="button" variant="outline" onClick={() => addBlockAfter(idx)} title="Dela intervallet"><Plus className="h-4 w-4"/></Button><Button type="button" variant="outline" onClick={() => removeBlock(idx)} title="Ta bort intervallet" disabled={plan.length<=1}><Trash2 className="h-4 w-4"/></Button></div>
              </div>
            ))}
          </CardContent>
        </Card>

        {/* One-off Withdrawals */}
        <Card className="shadow-sm">
          <CardHeader><CardTitle>Uttag (engångsbelopp vid viss ålder)</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {withdrawals.length === 0 && (<p className="text-sm text-slate-600">Inga uttag tillagda ännu.</p>)}
            {withdrawals.map((w) => (
              <div key={w.id} className="grid grid-cols-1 items-end gap-4 sm:grid-cols-8">
                <div className="sm:col-span-2"><Label>Etikett</Label><Input type="text" value={w.label} onChange={e => updateWithdrawal(w.id, 'label', e.target.value)} placeholder="t.ex. Bilköp" /></div>
                <div className="sm:col-span-2"><Label>Ålder</Label><Input type="number" value={w.age} onChange={e => updateWithdrawal(w.id, 'age', Number(e.target.value))} /></div>
                <div className="sm:col-span-3"><Label>Belopp (SEK)</Label><Input type="number" value={w.amount} onChange={e => updateWithdrawal(w.id, 'amount', Math.max(0, Number(e.target.value)))} /></div>
                <div><Button type="button" variant="outline" onClick={() => removeWithdrawal(w.id)} title="Ta bort"><Trash2 className="h-4 w-4"/></Button></div>
              </div>
            ))}
            <Button type="button" variant="outline" onClick={addWithdrawal}><Plus className="h-4 w-4 mr-2"/>Lägg till engångsuttag</Button>
          </CardContent>
        </Card>

        {/* Recurring Withdrawals */}
        <Card className="shadow-sm">
          <CardHeader><CardTitle>Återkommande uttag (månadsvis)</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {recurrings.length === 0 && (<p className="text-sm text-slate-600">Inga återkommande uttag ännu.</p>)}
            {recurrings.map((r) => (
              <div key={r.id} className="grid grid-cols-1 items-end gap-4 sm:grid-cols-10">
                <div className="sm:col-span-3"><Label>Etikett</Label><Input type="text" value={r.label} onChange={e => updateRecurring(r.id, 'label', e.target.value)} placeholder="t.ex. Föräldraledighet" /></div>
                <div className="sm:col-span-2"><Label>Från ålder</Label><Input type="number" value={r.startAge} onChange={e => updateRecurring(r.id, 'startAge', Number(e.target.value))} /></div>
                <div className="sm:col-span-2"><Label>Till ålder</Label><Input type="number" value={r.endAge} onChange={e => updateRecurring(r.id, 'endAge', Number(e.target.value))} /></div>
                <div className="sm:col-span-2"><Label>Belopp/mån (SEK)</Label><Input type="number" value={r.amountPerMonth} onChange={e => updateRecurring(r.id, 'amountPerMonth', Math.max(0, Number(e.target.value)))} /></div>
                <div><Button type="button" variant="outline" onClick={() => removeRecurring(r.id)} title="Ta bort"><Trash2 className="h-4 w-4"/></Button></div>
              </div>
            ))}
            <Button type="button" variant="outline" onClick={addRecurring}><Plus className="h-4 w-4 mr-2"/>Lägg till återkommande</Button>
          </CardContent>
        </Card>

        {/* Charts */}
        <Tabs defaultValue="wealth">
          <TabsList>
            <TabsTrigger value="wealth">Förmögenhet över tid</TabsTrigger>
            <TabsTrigger value="income">Månadslön vid uttag</TabsTrigger>
            <TabsTrigger value="tabell">Tabell</TabsTrigger>
          </TabsList>

          <TabsContent value="wealth">
            <Card className="shadow-sm">
              <CardHeader><CardTitle>Jämförelse: Börs vs. Sparkonto {adjustForInflation ? "(reala SEK)" : "(nominella SEK)"}</CardTitle></CardHeader>
              <CardContent style={{ height: 440 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={series} margin={{ top: 10, right: 20, bottom: 10, left: 24 }}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis type="number" dataKey="age" scale="linear" domain={[startAge, startAge + horizonYears]} ticks={ageTicks} interval={0} tickFormatter={(v)=>`Ålder ${Math.round(Number(v))}`} allowDecimals={false} tick={{ fontSize: 12 }} />
                    <YAxis type="number" domain={[0, yMax]} tickFormatter={(v) => formatCurrencySEK(v)} width={120} />
                    <Tooltip content={<WealthTooltip />} />
                    <Legend formatter={(v) => v === 'market' ? 'Börs' : (v === 'savings' ? 'Sparkonto' : v)} />
                    {recurringAreas.map((a, i) => (<ReferenceArea key={`ra-${i}`} x1={a.x1} x2={a.x2} y1={0} y2="auto" fillOpacity={0.08} fill="#94a3b8" />))}
                    <Line type="monotone" dataKey="market" dot={<WithdrawDot />} activeDot={<WithdrawActiveDot />} strokeWidth={2} isAnimationActive={false} />
                    <Line type="monotone" dataKey="savings" dot={false} stroke="#374151" strokeDasharray="5 4" strokeWidth={2} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="income">
            <Card className="shadow-sm">
              <CardHeader><CardTitle>Uträknad &quot;månadslön&quot; vid {(withdrawalRatePct).toFixed(1)} % uttag</CardTitle></CardHeader>
              <CardContent style={{ height: 440 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={withdrawalTable} margin={{ top: 10, right: 20, bottom: 10, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="age" tick={{ fontSize: 12 }} />
                    <YAxis tickFormatter={(v) => formatCurrencySEK(v)} width={90} />
                    <Tooltip formatter={(value: number | string, name: string) => [formatCurrencySEK(Number(value)), name === 'marketMonthly' ? 'Börs' : 'Sparkonto']} labelFormatter={(l: unknown) => `Ålder: ${l}`} />
                    <Legend formatter={(v) => v === 'marketMonthly' ? 'Börs' : 'Sparkonto'} />
                    <Bar dataKey="marketMonthly">
                      {withdrawalTable.map((r, i) => (<Cell key={`mm-${i}`} fill={r.marketMonthly >= goalMonthlyIncome ? '#10b981' : undefined} />))}
                    </Bar>
                    <Bar dataKey="savingsMonthly">
                      {withdrawalTable.map((r, i) => (<Cell key={`sm-${i}`} fill={r.savingsMonthly >= goalMonthlyIncome ? '#10b981' : undefined} />))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="tabell">
            <Card className="shadow-sm">
              <CardHeader>
                <CardTitle>Årsvisa värden</CardTitle>
                <p className="text-sm text-slate-600">Den första raden som når din mållön markeras grönt.</p>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead>
                      <tr className="text-left border-b">
                        <th className="py-2 pr-4">År</th>
                        <th className="py-2 pr-4">Ålder</th>
                        <th className="py-2 pr-4">Förmögenhet (börs)</th>
                        <th className="py-2 pr-4">Förmögenhet (sparkonto)</th>
                        <th className="py-2 pr-4">Månadslön {(withdrawalRatePct).toFixed(1)} % (börs)</th>
                        <th className="py-2 pr-4">Månadslön {(withdrawalRatePct).toFixed(1)} % (sparkonto)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {withdrawalTable.map((r, i) => (
                        <tr key={r.year} className={`border-b last:border-0 ${i === firstGoalIndex && firstGoalIndex !== -1 ? 'bg-emerald-50 font-medium' : ''}`}>
                          <td className="py-2 pr-4">{r.year}</td>
                          <td className="py-2 pr-4">{r.age}</td>
                          <td className="py-2 pr-4">{formatCurrencySEK(r.market)}</td>
                          <td className="py-2 pr-4">{formatCurrencySEK(r.savings)}</td>
                          <td className="py-2 pr-4">{formatCurrencySEK(r.marketMonthly)}</td>
                          <td className="py-2 pr-4">{formatCurrencySEK(r.savingsMonthly)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        <Card className="shadow-sm">
          <CardHeader><CardTitle>Tips på extra funktionalitet</CardTitle></CardHeader>
          <CardContent>
            <ul className="list-disc pl-6 space-y-2 text-slate-700">
              <li>Avgifter/skatt: Lägg in årlig total avgift (TER) och kapitalskatt för mer realistisk prognos.</li>
              <li>Volatilitet/utfallsintervall: Visa optimistiskt/bas/negativt scenario eller kör Monte Carlo.</li>
              <li>Engångsinsättningar/uttag: Stöd för större klumpsummor vissa år (t.ex. bostadsköp).</li>
              <li>Målspårning: Sätt ett målbelopp och få notiser när prognosen når det.</li>
              <li>Portföljmix: Olika avkastning/avgift för aktier/räntor med glidande andel över tiden.</li>
              <li>Inflation: Redan stöd – bocka i för reala SEK.</li>
            </ul>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

// ========= Lightweight self-tests =========
if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production') {
  try {
    const p1 = normalizePlan([
      { id: 'a', startAge: 30, endAge: 35, monthly: 3000 },
      { id: 'b', startAge: 35, endAge: 40, monthly: 3000 },
    ], 30, 10, true);
    console.assert(p1.length === 1 && p1[0].startAge === 30 && p1[0].endAge === 40, 'normalizePlan merge=true failed');

    const p2 = normalizePlan([
      { id: 'a', startAge: 30, endAge: 35, monthly: 3000 },
      { id: 'b', startAge: 35, endAge: 40, monthly: 3000 },
    ], 30, 10, false);
    console.assert(p2.length === 2, 'normalizePlan merge=false should keep split');

    const d = makeDefaultPlan(25, 11);
    console.assert(d[0].startAge === 25 && d[d.length - 1].endAge === 36, 'makeDefaultPlan range failed');

    const mr = monthlyRate(12); const annualized = Math.pow(1 + mr, 12) - 1;
    console.assert(Math.abs(annualized - 0.12) < 1e-3, 'monthlyRate mismatch');

    const sim = runSimulation({
      startAge: 30, horizonYears: 10, initialCapital: 100000, annualReturnPct: 6,
      savingsAnnualPct: 1.5, adjustForInflation: false, inflationPct: 2,
      plan: normalizePlan(makeDefaultPlan(30, 10, 3000), 30, 10, true),
      withdrawals: [], recurrings: [], withdrawalRatePct: 4, goalMonthlyIncome: 20000,
    });
    console.assert(sim.series.length === 10 * 12 + 1, 'simulation should output months+1 points');
    console.assert(sim.yMax >= Math.max(...sim.series.map(p => p.market)), 'yMax covers market values');

    const wSim = runSimulation({
      startAge: 30, horizonYears: 5, initialCapital: 0, annualReturnPct: 6,
      savingsAnnualPct: 1, adjustForInflation: false, inflationPct: 2,
      plan: normalizePlan(makeDefaultPlan(30, 5, 3000), 30, 5, true),
      withdrawals: [{ id: 'w', age: 31, amount: 50000, label: 'Bil' }], recurrings: [], withdrawalRatePct: 4, goalMonthlyIncome: 20000,
    });
    const idx = Math.round((31 - 30) * 12);
    console.assert(Math.abs((wSim.series[idx]?.withdrawAmount || 0) - 50000) < 1e-6, 'one-off withdrawal amount attached to the correct month');
  } catch (e) {
    
    console.warn('Self-tests failed', e);
  }
}

