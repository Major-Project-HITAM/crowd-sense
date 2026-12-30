import {useEffect, useRef, useState} from "react";
import {Map as MapIcon, Activity, AlertTriangle, Navigation} from "lucide-react";
import {ResponsiveContainer, AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid} from "recharts";
import {formatOccupancy} from "./crowdDisplay.mjs";
import {summarizeChecks} from "./plannerSupervisor.mjs";
const stopLabel = s => s.display_name || s.stop_name;
const DAYS = ["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"];
const HOURS = Array.from({length:17}, (_,i)=>i+6);
const MAP_TILE_URL = import.meta.env.VITE_MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const MAP_TILE_ATTRIBUTION = import.meta.env.VITE_MAP_TILE_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';

const CROWD_STYLES = {
  Low: {
    badge: "bg-emerald-50 text-emerald-700 border border-emerald-200",
    bar: "bg-emerald-500",
    hex: "#10B981",
    text: "text-emerald-700",
  },
  Moderate: {
    badge: "bg-amber-50 text-amber-700 border border-amber-200",
    bar: "bg-amber-500",
    hex: "#F59E0B",
    text: "text-amber-700",
  },
  High: {
    badge: "bg-orange-50 text-orange-700 border border-orange-200",
    bar: "bg-orange-500",
    hex: "#EA580C",
    text: "text-orange-700",
  },
  "Very High": {
    badge: "bg-rose-50 text-rose-700 border border-rose-200",
    bar: "bg-rose-500",
    hex: "#E11D48",
    text: "text-rose-700",
  },
  Overcrowded: {
    badge: "bg-red-100 text-red-800 border border-red-300",
    bar: "bg-red-600",
    hex: "#DC2626",
    text: "text-red-800",
  },
  Critical: {
    badge: "bg-purple-100 text-purple-900 border border-purple-300",
    bar: "bg-purple-700",
    hex: "#6D28D9",
    text: "text-purple-900",
  },
  UNKNOWN: {
    badge: "bg-slate-100 text-slate-600 border border-slate-200",
    bar: "bg-slate-400",
    hex: "#64748B",
    text: "text-slate-600",
  },
};



async function api(path,key,signal,method="GET") {
  const response = await fetch("/api/"+path,{
    method,signal,cache:"no-store",redirect:"error",
    headers:{Authorization:"Bearer "+key}
  });
  if(!response.ok) throw new Error(response.status===401 ? "Access denied" : "HTTP "+response.status);
  return response.json();
}

export default function App(){
  const [key,login]=useState("");
  const [error,fail]=useState("");
  const [busy,wait]=useState(false);
  async function enter(event){
    event.preventDefault();
    const value=event.currentTarget.elements.access.value.trim();
    if(!value || busy) return;
    wait(true);fail("");
    try{
      await api("analytics/planner-checks",value,AbortSignal.timeout(8000));
      login(value);
    } catch(e){
      fail(e.message==="Access denied" ? "Check your operator key." : "Cannot reach the operator API. Check the backend.");
    } finally {wait(false);}
  }
  if(key) return <Dashboard token={key} exit={()=>login("")}/>;
  return <main className="min-h-screen bg-[#F3F2F8] grid place-items-center p-5">
    <form onSubmit={enter} className="w-full max-w-sm bg-white rounded-3xl shadow-sm p-7 space-y-5">
      <Navigation className="text-violet-800"/>
      <div><p className="text-xs font-bold text-violet-800 uppercase tracking-wider">Crowd Sense · Hyderabad</p>
      <h1 className="text-2xl font-bold mt-1">Operator sign in</h1></div>
      <label className="block text-sm">Operator key<input name="access" type="password" required autoComplete="current-password"
        className="block mt-2 w-full rounded-xl border p-3"/></label>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <button disabled={busy} className="w-full rounded-xl bg-[#5B21B6] text-white p-3">{busy?"Checking…":"Open dashboard"}</button>
    </form></main>;
}

function Dashboard({token,exit}){
  const now=new Date(Date.now()+330*60000);
  const [dayOfWeek,setDay]=useState((now.getUTCDay()+6)%7);
  const [hour,setHour]=useState(Math.max(6,Math.min(22,now.getUTCHours())));
  const [version,reload]=useState(0);
  const [snapshot,setSnapshot]=useState(null);
  const [checks,setChecks]=useState(null);
  const [message,setMessage]=useState("");
  const [syncing,setSyncing]=useState(false);
  const [heatmapFilter,setHeatmapFilter]=useState("ALL");
  const [clusterMode,setClusterMode]=useState(true);
  const [mapZoom,setMapZoom]=useState(11);
  const mapContainerRef=useRef(null),leafletMapRef=useRef(null),markerLayerRef=useRef(null);
  const period=[dayOfWeek,hour,version].join("-");
  const data=snapshot?.period===period?snapshot:null;
  const metrics=data?.health?.model_metrics;
  const dataSourceLabel=metrics?.data_source||"unverified";
  const totalFeedbackReports=data?.map?.total_feedback_reports??"—";
  const busiestStops=data?.busy?.busiest_stops||[];
  const hourlyDemand=data?.curve?.hourly_demand||[];
  const heatmapPoints=data?.map?.points||EMPTY;
  const stats=summarizeChecks(checks||[]);

  useEffect(()=>{
    const ctrl=new AbortController();
    const params="day_of_week="+dayOfWeek+"&hour="+hour;
    const endpoints={health:"health", busy:"analytics/busiest-stops?"+params+"&limit=25",
        curve:"analytics/hourly-demand?day_of_week="+dayOfWeek, map:"analytics/heatmap?"+params+"&limit=6000"};
    const entries=Object.entries(endpoints);
    Promise.allSettled(entries.map(([,p])=>api(p,token,AbortSignal.any([ctrl.signal,AbortSignal.timeout(30000)]))))
      .then(results=>{
        if(ctrl.signal.aborted) return;
        const next={period,errors:[]};
        results.forEach((r,i)=>{
          const name=entries[i][0];
          if(r.status==="fulfilled") next[name]=r.value;
          else next.errors.push(["Model","Busiest stops","Hourly demand","Heatmap"][i]);
        });
        setSnapshot(next);
      });
    return ()=>ctrl.abort();
  },[dayOfWeek,hour,period,token]);

  useEffect(()=>{
    const ctrl=new AbortController();
    async function update(){
      try{
        const d=await api("analytics/planner-checks",token,AbortSignal.any([ctrl.signal,AbortSignal.timeout(7000)]));
        if(!ctrl.signal.aborted) setChecks(d.checks);
      } catch(e){
        if(!ctrl.signal.aborted){
          if(e.message==="Access denied") exit();
          else setChecks(null);
        }
      }
    }
    update();
    const id=setInterval(update,10000);
    return ()=>{ctrl.abort(); clearInterval(id);};
  },[token,version,exit]);

  async function sync(){
    setSyncing(true);setMessage("");
    try{
      const d=await api("telemetry/gtfs-rt/sync",token,AbortSignal.timeout(20000),"POST");
      setMessage(d.mode==="gtfs_rt_adapter"?"Demo feed refreshed.":"Feed refresh complete.");
      reload(n=>n+1);
    }catch{setMessage("Could not refresh the feed.");}
    finally{setSyncing(false);}
  }

  useEffect(()=>()=>{leafletMapRef.current?.remove();leafletMapRef.current=null;markerLayerRef.current=null;},[]);
  useEffect(()=>{
    if (!window.L || !mapContainerRef.current) return;
    if (!leafletMapRef.current) {
      const map = window.L.map(mapContainerRef.current, { preferCanvas: true, zoomAnimation: false, fadeAnimation: false }).setView([17.4126, 78.4772], 11);
      window.L.tileLayer(MAP_TILE_URL, {  attribution: MAP_TILE_ATTRIBUTION, maxZoom: 19, keepBuffer: 1, updateWhenIdle: true,}).addTo(map);
      map.on("zoomend", () => setMapZoom(map.getZoom()));
      leafletMapRef.current = map;
      markerLayerRef.current = window.L.layerGroup().addTo(map);
    }
    if (markerLayerRef.current) {
      markerLayerRef.current.clearLayers();
      const filtered =
        heatmapFilter === "OVER"
          ? heatmapPoints.filter(p => formatOccupancy(p.predicted_passengers, p.bus_capacity || p.intended_capacity || metrics?.bus_capacity, p.occupancy_pct).pct >= 100)
          : heatmapPoints;

      const drawStop = (p) => {
        const occ = formatOccupancy(p.predicted_passengers, p.bus_capacity || p.intended_capacity || metrics?.bus_capacity, p.occupancy_pct);
        const tier = occ.tier;
        const style = CROWD_STYLES[tier] || CROWD_STYLES.Moderate;
        const radius = Math.max(4, Math.min(12, Math.round((p.route_count || 1) / 30) + 4));
        const circle = window.L.circleMarker([p.lat, p.lon], { radius, fillColor: style.hex, color: "#4C1D95", weight: 1.5, opacity: 0.95, fillOpacity: 0.9 });
        const popup = document.createElement("div");
        popup.textContent = p.stop_name + " · " + tier + " (" + occ.detail + ")";
        circle.bindPopup(popup);
        circle.addTo(markerLayerRef.current);
      };

      if (clusterMode && mapZoom < 14) {
        const cellSize = 360 * 60 / (256 * 2 ** mapZoom);
        const buckets = new Map();
        filtered.forEach((p) => {
          const key = `${Math.floor(p.lat / cellSize)}_${Math.floor(p.lon / cellSize)}`;
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push(p);
        });
        buckets.forEach((group) => {
          if (group.length === 1) return drawStop(group[0]);
          const count = group.length;
          const avgLat = group.reduce((s, x) => s + x.lat, 0) / count;
          const avgLon = group.reduce((s, x) => s + x.lon, 0) / count;
          const icon = window.L.divIcon({
            className: "",
            iconSize: [34, 34],
            iconAnchor: [17, 17],
            html: `<div style="width:34px;height:34px;border-radius:10px;background:#5B21B6;color:#FFF;border:2px solid #DDD6FE;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;cursor:pointer;">${count}</div>`,
          });
          const m = window.L.marker([avgLat, avgLon], { icon });
          m.on("click", () => leafletMapRef.current?.setView([avgLat, avgLon], Math.min(15, mapZoom + 2), { animate: false }));
          m.addTo(markerLayerRef.current);
        });
      } else {
        filtered.forEach(drawStop);
      }
    }

  },[heatmapPoints,heatmapFilter,clusterMode,mapZoom,metrics]);

  const control="bg-white/10 hover:bg-white/20 rounded-xl p-2 text-sm";
  return <div className="min-h-screen bg-[#F3F2F8] text-slate-900 pb-10">
    <header className="bg-[#5B21B6] text-white">
      <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-4 px-6 py-5">
        <div><h1 className="text-xl font-bold">Crowd Sense · Operator</h1>
        <p className="text-xs text-violet-100">Hyderabad · TGSRTC · {dataSourceLabel}</p></div>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Weekday" className={control} value={dayOfWeek} onChange={e=>setDay(+e.target.value)}>
            {DAYS.map((d,i)=><option className="text-black" value={i} key={d}>{d}</option>)}</select>
          <select aria-label="Hour" className={control} value={hour} onChange={e=>setHour(+e.target.value)}>
            {HOURS.map(h=><option className="text-black" value={h} key={h}>{String(h).padStart(2,"0")}:00 IST</option>)}</select>
          <button className={control} onClick={()=>reload(n=>n+1)}>Refresh</button>
          <button className={control} disabled={syncing} onClick={sync}>{syncing?"Syncing…":"Sync feed"}</button>
          <button className={control} onClick={exit}>Sign out</button>
        </div>
      </div>
    </header>
    <div role="status" className="max-w-[1440px] mx-auto px-6 pt-3 text-sm text-slate-600">
      {!data?"Loading analytics…":data.errors.length?"Unavailable · "+data.errors.join(", ")+" · Try Refresh.":"Stop estimates for "+DAYS[dayOfWeek]+" at "+hour+":00 IST"}
      {" "+message}
      {!window.L && " Map library unavailable."}
    </div>
        <main style={{ isolation: "isolate" }} className="max-w-[1440px] mx-auto px-4 lg:px-6 pt-4 flex flex-col gap-4">
          <section className="rounded-3xl bg-white border border-slate-200 p-4">
            <h2 className="font-bold text-sm">Planner reliability</h2>
            <p className="mt-1 text-xs text-slate-500">Last 100 passenger app reports received by this server. Updates every 10 seconds. Restarts clear the sample.</p>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mt-3">
              {!checks ? <p>Waiting for planner reports…</p> : [
                ["Searches counted", stats.completed], ["Final failures", stats.failed + " · " + stats.failureRate],
                ["Recovered after retry", stats.recovered + " of " + stats.retried],
                ["No routes returned", stats.empty], ["95th percentile", stats.p95],
              ].map(([label, value]) => (
                <div key={label} className="rounded-2xl bg-[#F3F2F8] px-3 py-2">
                  <div className="text-xs text-slate-600">{label}</div>
                  <div className="mt-1 text-sm font-bold text-[#5B21B6]">{value}</div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-slate-500">Includes retry time. Excludes cancelled searches and rejected inputs ({stats.invalid}). Empty results count as successful responses.</p>
            {stats.lastFailure && <p className="mt-1 text-xs text-amber-800">Most recent failure · {stats.lastFailure}</p>}
          </section>
          {metrics?.models && <section className="rounded-3xl bg-white border p-4 overflow-auto">
            <h2 className="font-bold text-sm">Model evaluation · {dataSourceLabel}</h2>
            <p className="text-xs text-slate-500 my-2">Training samples {metrics.training_samples ?? "—"} · Test samples {metrics.testing_samples ?? "—"} · {data.health.model_loaded?"Model loaded":"Fallback active"}</p>
            <table className="min-w-full text-left text-xs"><thead><tr>{["Model","MAE","RMSE","R²","Crowd accuracy"].map(k=><th key={k} className="p-2">{k}</th>)}</tr></thead>
            <tbody>{Object.entries(metrics.models).map(([name,m])=><tr className="border-t" key={name}>
              {[name,m.MAE,m.RMSE,m.R2_Score,m.Crowd_Classification_Accuracy==null?"—":m.Crowd_Classification_Accuracy+"%"].map((v,i)=><td key={i} className="p-2">{v??"—"}</td>)}
            </tr>)}</tbody></table></section>}
          {metrics && (
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              <div className="rounded-2xl bg-white border border-slate-200 p-4"><div className="text-[11px] text-slate-500">Model ({dataSourceLabel})</div><div className="font-bold text-sm text-[#5B21B6] mt-1">{metrics.best_model}</div></div>
              <div className="rounded-2xl bg-white border border-slate-200 p-4"><div className="text-[11px] text-slate-500">Macro F1</div><div className="font-mono text-sm text-emerald-700 mt-1">{metrics.models?.[metrics.best_model]?.Macro_F1 ?? "Not measured"}</div></div>
              <div className="rounded-2xl bg-white border border-slate-200 p-4"><div className="text-[11px] text-slate-500">MAE (passengers)</div><div className="font-mono text-sm text-slate-900 mt-1">{metrics.models?.[metrics.best_model]?.MAE ?? "—"}</div></div>
              <div className="rounded-2xl bg-white border border-slate-200 p-4"><div className="text-[11px] text-slate-500">Overcap Recall</div><div className="font-mono text-sm text-amber-700 mt-1">{metrics.models?.[metrics.best_model]?.Overcapacity_Detection_Recall ?? "Not measured"}</div></div>
              <div className="rounded-2xl bg-white border border-slate-200 p-4"><div className="text-[11px] text-slate-500">Reports</div><div className="font-mono text-sm text-[#5B21B6] mt-1">{totalFeedbackReports}</div></div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <section className="lg:col-span-7 rounded-3xl bg-white border border-slate-200 p-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900 inline-flex items-center gap-1.5"><MapIcon size={15} className="text-[#5B21B6]" /> Crowd Heatmap</h2>
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => setClusterMode(!clusterMode)} className="px-3 py-1 rounded-xl bg-[#F3F2F8] text-xs font-medium text-slate-800">{clusterMode ? "Clustered" : "All Pins"}</button>
                  <button type="button" onClick={() => setHeatmapFilter(heatmapFilter === "OVER" ? "ALL" : "OVER")} className="px-3 py-1 rounded-xl bg-[#F3F2F8] text-xs font-medium text-slate-800">{heatmapFilter === "OVER" ? "≥100% Only" : "Filter ≥100%"}</button>
                </div>
              </div>
              <div ref={mapContainerRef} style={{ width: "100%", height: "350px" }} className="rounded-2xl overflow-hidden border border-slate-200" />
            </section>

            <section className="lg:col-span-5 rounded-3xl bg-white border border-slate-200 p-4 flex flex-col">
              <h2 className="text-sm font-bold text-slate-900 mb-3 inline-flex items-center gap-1.5"><Activity size={15} className="text-[#5B21B6]" /> Hourly Demand ({DAYS[dayOfWeek]})</h2>
              <div className="h-[310px]">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={hourlyDemand}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="hour" stroke="#64748B" fontSize={11} />
                    <YAxis stroke="#64748B" fontSize={11} />
                    <Tooltip contentStyle={{ backgroundColor: "#FFFFFF", border: "1px solid #E2E8F0", borderRadius: "12px", color: "#0F172A" }} />
                    <Area type="monotone" dataKey="avg_passengers" stroke="#5B21B6" fill="#5B21B6" fillOpacity={0.18} strokeWidth={2} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </section>
          </div>

          <section className="rounded-3xl bg-white border border-slate-200 p-4 overflow-x-auto">
            <h2 className="text-sm font-bold text-slate-900 mb-3 inline-flex items-center gap-1.5"><AlertTriangle size={15} className="text-amber-600" /> Busiest Stops</h2>
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[10px] uppercase text-slate-500">
                  <th className="py-2 px-3">Rank</th>
                  <th className="py-2 px-3">Stop</th>
                  <th className="py-2 px-3">Routes</th>
                  <th className="py-2 px-3">Occupancy</th>
                  <th className="py-2 px-3">Status</th><th className="px-3">Suggested action</th>
                </tr>
              </thead>
              <tbody>
                {busiestStops.map((s, idx) => {
                  const occ = formatOccupancy(s.predicted_passengers, s.bus_capacity || s.intended_capacity || metrics?.bus_capacity, s.occupancy_pct);
                  const tier = occ.tier;
                  const style = CROWD_STYLES[tier] || CROWD_STYLES.Moderate;
                  return (
                    <tr key={s.stop_id} className="border-b border-slate-100 hover:bg-purple-50/40">
                      <td className="py-2 px-3 font-mono text-slate-500">#{idx + 1}</td>
                      <td className="py-2 px-3 font-semibold text-slate-900">{stopLabel(s)}</td>
                      <td className="py-2 px-3 font-mono text-slate-500">{s.route_count}</td>
                      <td className="py-2 px-3 font-mono text-slate-800">{occ.detail}</td>
                      <td className="py-2 px-3"><span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${style.badge}`}>{tier === "UNKNOWN" ? "Unavailable" : tier}</span></td><td className="px-3">{s.operator_action || "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        </main>
  </div>;
}
const EMPTY=[];
