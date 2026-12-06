import { useState } from 'react';
import { useTradingSession } from '@/hooks/useTradingSession';
import { usePolledData } from '@/hooks/useBackendAccount';
import { Shell, Panel, Hint, FilterSelect } from '@/components/product/ProductUI';
import DashboardChart, { StatRows } from '@/components/product/DashboardChart';
import { money, compact } from '@/lib/protocolModel';
import { ChartTools, SnapshotChart, DataError } from '@/components/product/DashboardTools';
import { fetchActivity, fetchHouse, fetchStats, fetchStatsHistory } from '@/lib/tradrbotApi';
import { fetchCandles } from '@/lib/pricesApi';
import { describeActivity, mapActivityPage } from '@/lib/accountActivity';
import { liquidationBands, pointSeries, shockSeries } from '@/lib/dashboardNetwork';
import { usdShort } from '@/lib/dashboardData';
import MarketIcon from '@/components/product/MarketIcon';
import { getMarkets, marketBySymbol } from '@/lib/mockMarkets';
const RANGES=[['24h','24H'],['7d','7D'],['30d','30D']];
const asset=name=>String(name||'').split('/')[0];
const dateLabel=t=>new Date(t).toLocaleDateString('en-US',{month:'short',day:'numeric'});
const rangeFormat=range=>range==='24h'?undefined:dateLabel;
// Stats history for one chart's range (each chart keeps its own range).
const useStatsHistory=range=>usePolledData(`stats-history:${range}`,()=>fetchStatsHistory(range),30_000);
export default function House() {
  const {account} = useTradingSession();
  const [market,setMarket]=useState('BTC');
  const [fundMetric,setFundMetric]=useState('balance');
  const [spread,setSpread]=useState('10');
  const [heatMarket,setHeatMarket]=useState('BTC'),[pnlMarket,setPnlMarket]=useState('BTC');
  const [heatTf,setHeatTf]=useState('15m');
  const [fundRange,setFundRange]=useState('24h'),[exposureRange,setExposureRange]=useState('24h');
  const [fundPaused,setFundPaused]=useState(false),[exposurePaused,setExposurePaused]=useState(false);
  const houseFeed=usePolledData('house',fetchHouse,10_000);
  const statsFeed=usePolledData('stats',fetchStats,10_000);
  const activityFeed=usePolledData('house-activity',()=>fetchActivity({limit:30}).then(mapActivityPage),10_000);
  const fundHistory=useStatsHistory(fundRange),exposureHistory=useStatsHistory(exposureRange);
  const candleFeed=usePolledData(`candles:${heatMarket}:${heatTf}`,()=>fetchCandles(`${heatMarket}-PERP`,heatTf),30_000);
  const house=houseFeed.data,stats=statsFeed.data;
  const markets=house?.markets??[];
  // Listed markets from the indexer, then the equities not listed yet (preview): priced, charted, not tradable.
  const listed=markets.length?markets.map(m=>asset(m.name)):['BTC','ETH'];
  const names=[...listed,...getMarkets().map(m=>asset(m.symbol.replace('-PERP',''))).filter(m=>!listed.includes(m))];
  const marketItems=names.map(m=>{const info=marketBySymbol(`${m}-PERP`);return [m,m,info&&<MarketIcon market={info} size={16}/>];});
  const byName=m=>markets.find(item=>asset(item.name)===m);
  const free=Number(stats?.bankroll??house?.bankroll??0);
  const debt=Number(stats?.queue.total??house?.queue??0);
  const housePnL=Number(stats?.housePnl??house?.housePnl??0);
  // The pool balance over time, rebuilt backwards from today's balance: the pool's cash moves with what it wins from
  // traders (housePnl) plus what it owes but couldn't pay yet (a win that goes to the line doesn't leave the pool).
  // Team top-ups aren't in the history.
  const histPoints=fundHistory.data?.points??[];
  const lastP=histPoints.at(-1);
  const moved=p=>Number(p.housePnl||0)+Number(p.queue||0);
  const balanceSeries=stats&&lastP?histPoints.map(p=>({t:p.t*1000,p:Math.max(0,free-(moved(lastP)-moved(p)))})):[];
  const FUND={balance:['Pool balance over time','Pool balance'],housePnl:['Pool profit / loss over time','Profit / loss'],queue:['Owed to traders over time','Owed to traders']};
  const unavailable=(feed,what)=>feed.error&&!feed.data?<DataError what={what} error={feed.error} onRetry={feed.retry}/>:null;
  const exposurePoints=exposureHistory.data?.markets.find(m=>asset(m.name)===market)?.points??[];
  const heat=byName(heatMarket),candles=(candleFeed.data??[]).map(c=>({...c,p:c.c})),price=Number(heat?.price??0)||Number(candles.at(-1)?.c??0);
  const bands=liquidationBands(heat?.liquidationMap);
  const pnlInfo=byName(pnlMarket);
  const placement=account.queue[0];
  const marketControl=<FilterSelect label="House analysis market" value={market} onChange={setMarket} items={marketItems}/>;
  const allOi=names.reduce((sum,m)=>{const l=Number(byName(m)?.longOi??0),sh=Number(byName(m)?.shortOi??0);return sum+l+sh;},0);
  const backed=stats?debt<=0:null;
  return <Shell dashboard="house" title="Proof of reserves">
    <div className="tb-profile tb-por">
      <section className="tb-profile-head tb-por-head">
        <div>
          <h1>Proof of reserves</h1>
          <p className="tb-por-lede">Every trade settles against one on-chain pool. These numbers are read live from the program.</p>
        </div>
        {backed!=null&&<span className={`tb-por-status ${backed?'is-ok':'is-owed'}`}><i/>{backed?'Every profit paid':`$${money(debt)} waiting to be paid`}</span>}
      </section>

      <section className="tb-kpis" aria-label="Pool summary">
        <div>
          <span>Pool funds</span>
          <strong>{stats?'$'+money(free):'—'}</strong>
          <small>Available to pay winners</small>
        </div>
        <div>
          <span>Owed to traders</span>
          <strong>{stats?'$'+money(debt):'—'}</strong>
          <small>{stats?(debt>0?`${stats.queue.entries} in the payment queue`:'Nothing pending'):' '}</small>
        </div>
        <div>
          <span>Open interest</span>
          <strong>{house?'$'+compact(allOi):'—'}</strong>
          <small>{house?`${house.positions??0} open position${house.positions===1?"":"s"}`:' '}</small>
        </div>
        <div>
          <span>Pool profit / loss</span>
          <strong className={housePnL>=0?'pm-up':'pm-down'}>{stats?`${housePnL>=0?'+':'−'}$${money(Math.abs(housePnL))}`:'—'}</strong>
          <small>All time</small>
        </div>
      </section>
      {unavailable(statsFeed,'pool stats')}

      <Panel title={FUND[fundMetric][0]} className="ds-plot-panel" aside={<ChartTools label="Pool chart range" range={fundRange} onRange={setFundRange} ranges={RANGES} paused={fundPaused} onPause={setFundPaused}><FilterSelect label="Pool chart metric" value={fundMetric} onChange={setFundMetric} items={Object.entries(FUND).map(([id,[,l]])=>[id,l])}/></ChartTools>}>
        {unavailable(fundHistory,'pool history')||<SnapshotChart paused={fundPaused} zero xFormat={rangeFormat(fundRange)} empty={fundHistory.loading||(fundMetric==='balance'&&!stats)?'Loading…':'No activity yet.'} label={FUND[fundMetric][0]} height={300} series={fundHistory.data?[{name:FUND[fundMetric][1],data:fundMetric==='balance'?balanceSeries:pointSeries(fundHistory.data.points,fundMetric),fill:true}]:[]}/>}
        {fundMetric==='balance'&&<p className="tb-por-note">The money the pool has to pay winners. It goes up when traders lose and down when they win.</p>}
      </Panel>

      <Panel title="Open positions by market">
        <table className="ds-mini-table tb-por-table"><thead><tr><th>Market</th><th>Long</th><th>Short</th><th>Net</th></tr></thead><tbody>
          {names.map(m=>{const l=Number(byName(m)?.longOi??0),sh=Number(byName(m)?.shortOi??0);const info=marketBySymbol(`${m}-PERP`);return <tr key={m}><td><span className="ds-asset-cell">{info&&<MarketIcon market={info} size={16}/>}{m}</span></td><td>{usdShort(l)}</td><td>{usdShort(sh)}</td><td>{usdShort(l-sh)}</td></tr>;})}
        </tbody></table>
        {unavailable(houseFeed,'open positions')}
      </Panel>

      <details className="tb-more-stats">
        <summary>Advanced</summary>
        <div className="tb-por-advanced">
          <Panel title="All pool stats">
            {stats?<StatRows rows={[["Pool funds",'$'+money(free)],["Deposits",'$'+money(Number(stats.deposits))],["Withdrawals",'$'+money(Number(stats.withdrawals))],["Pool profit / loss",'$'+money(housePnL),housePnL>=0?'up':'down'],["Owed to traders",'$'+money(debt)],["Fees",'$'+money(Number(stats.fees))],["Network volume",'$'+compact(Number(stats.volume))],["Payouts ever queued",house?.queuedPayouts??'—'],["Your place in line",placement?`#${placement.position}`:'None']]}/>:<div className="pm-empty">Loading…</div>}
          </Panel>
          <Panel title="Long vs short over time" className="ds-plot-panel" aside={<ChartTools label="Exposure range" range={exposureRange} onRange={setExposureRange} ranges={RANGES} paused={exposurePaused} onPause={setExposurePaused}>{marketControl}</ChartTools>}>
            {unavailable(exposureHistory,'exposure history')||<SnapshotChart paused={exposurePaused} xFormat={rangeFormat(exposureRange)} empty={exposureHistory.loading?'Loading…':'No open interest yet.'} label={`${market} long and short open interest`} height={240} series={exposurePoints.length?[
              {name:`${market} long`,color:'#15803d',data:pointSeries(exposurePoints,'longOi')},
              {name:`${market} short`,color:'#dc2626',data:pointSeries(exposurePoints,'shortOi')},
            ]:[]}/>}
          </Panel>
          <Panel title="Pool profit / loss if the price moves" aside={<div className="ds-chart-controls"><Hint text="What the pool would gain or lose on open positions if the price moved by this much now."/><FilterSelect label="Scenario market" value={pnlMarket} onChange={setPnlMarket} items={marketItems}/></div>} className="ds-plot-panel">
            {unavailable(houseFeed,'pool exposure')||<DashboardChart label={`Pool PnL for ${pnlMarket} price moves from minus ten to plus ten percent`} height={210} zero xFormat={v=>`${v.toFixed(1)}%`} empty={houseFeed.loading?'Loading…':'No open positions.'} series={pnlInfo?.shocks?.length?[{name:'Pool PnL',data:shockSeries(pnlInfo.shocks),fill:true}]:[]}/>}
          </Panel>
          <Panel title="Liquidation heatmap" className="ds-plot-panel ds-heatmap-panel" aside={<div className="ds-chart-controls"><FilterSelect label="Heatmap market" value={heatMarket} onChange={setHeatMarket} items={marketItems}/><FilterSelect label="Heatmap timeframe" value={heatTf} onChange={setHeatTf} items={[["5m","5m"],["15m","15m"],["1h","1h"]]}/><FilterSelect label="Heatmap range" value={spread} onChange={setSpread} items={[["10","±10%"],["25","±25%"],["50","±50%"]]}/></div>}>
            {unavailable(houseFeed,'liquidation map')||<DashboardChart label={`${heatMarket} liquidation price bands with candles`} height={420} format={v=>'$'+money(v,0)} empty={candleFeed.error?`Couldn't load prices: ${candleFeed.error}`:'Loading…'} domain={price?[price*(1-Number(spread)/100),price*(1+Number(spread)/100)]:undefined} bands={bands} markers={price?[{value:price,label:'$'+money(price,0)}]:[]} series={candles.length?[{name:`${heatMarket} price`,data:candles,candles:true}]:[]}/>}
          </Panel>
          <Panel title="Latest settlements">{unavailable(activityFeed,'activity')||(activityFeed.data?.rows.length?activityFeed.data.rows.slice(0,12).map(e=><div className="pm-event" key={e.id}><time>{new Date(e.time).toLocaleTimeString()}</time><span>{describeActivity(e)}</span></div>):<div className="pm-empty">{activityFeed.loading?'Loading…':'No settlements yet.'}</div>)}</Panel>
        </div>
      </details>
    </div>
  </Shell>;
}
