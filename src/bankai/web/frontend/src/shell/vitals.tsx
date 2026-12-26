import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, ArrowUpCircle, AlertCircle, Moon, RefreshCw, Sun } from '@/icons';
import { setTheme, useTheme } from '@/shell/theme';
import { Spinner, cn } from '@zonsh/ui';
import { api, type SystemUsage, type UpdateStatus, type VpnStatus } from '@/lib/api';
import { toast } from '@/lib/toast';
import { driveSlow } from '@/lib/drives';

/** Ask again a while after each answer: a slow server never has several asks stacked on it. */
function usePoll(ask: () => Promise<unknown>, ms: number) {
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function tick() {
      if (!document.hidden) await latest.current().catch(() => undefined);
      if (alive) timer = window.setTimeout(() => void tick(), ms);
    }
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [ms]);
}

const rate = (bytes: number | null | undefined) => (bytes == null ? '–' : (bytes / 1024 ** 2).toFixed(bytes >= 10 * 1024 ** 2 ? 0 : 1));

/** The machine at the sidebar's foot, on every page: network, a processor or drive at its limit, VPN, updates, the light. */
export function Vitals() {
  const [usage, setUsage] = useState<SystemUsage | null>(null);
  const theme = useTheme();
  usePoll(async () => setUsage(await api.systemUsage()), 10_000);
  const slow = usage?.disks?.filter(driveSlow) ?? [];
  const cpu = usage?.cpu?.percent ?? 0;
  return (
    <div className='flex shrink-0 flex-col gap-1.5 pb-3 pl-5 pr-3.5 pt-2 text-12 text-muted-foreground'>
      <Link to='/dashboard#machine' className='flex items-center gap-x-3 whitespace-nowrap rounded-md hover:text-foreground focus-ring'>
        <span className='flex items-center gap-2.5' title='Download, MiB/s'><ArrowDown className='size-4' /><span className='text-foreground'>{rate(usage?.network?.received_per_second)}</span></span>
        <span className='flex items-center gap-1.5' title='Upload, MiB/s'><ArrowUp className='size-4' />{rate(usage?.network?.sent_per_second)}</span>
        {slow.length > 0
          ? <span className='ml-auto text-warning'>{slow.map((disk) => disk.letters.join('') + ':').join(' ')} slow</span>
          : cpu >= 90 && <span className='ml-auto text-warning'>CPU {Math.round(cpu)}%</span>}
      </Link>
      <div className='flex items-center gap-1'>
        <Vpn />
        <span className='ml-auto' />
        <Update />
        <button type='button' onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label={theme === 'dark' ? 'Light' : 'Dark'} title={theme === 'dark' ? 'Light' : 'Dark'} className='flex size-7 cursor-pointer max-lg:-mr-[10px] max-lg:size-[36px] items-center justify-center rounded-md hover:bg-nav-hover hover:text-foreground focus-ring'>
          {theme === 'dark' ? <Sun className='size-4' /> : <Moon className='size-4' />}
        </button>
      </div>
    </div>
  );
}

function Vpn() {
  const [status, setStatus] = useState<VpnStatus | null>(null);
  const [connecting, setConnecting] = useState(false);
  async function refresh() {
    try { setStatus(await api.vpnStatus()); }
    catch (error: any) { setStatus({ connected: false, status: 'unavailable', detail: error.message }); }
  }
  usePoll(refresh, 30_000);
  const connected = status?.connected === true;
  const off = status !== null && !connected;

  async function click() {
    if (!off) return refresh();
    setConnecting(true);
    try {
      const next = await api.vpnConnect();
      setStatus(next);
      if (next.connected) toast.success('VPN connected');
      else toast.error('The VPN did not connect');
    } catch (error: any) {
      toast.error(error.message);
      await refresh();
    } finally {
      setConnecting(false);
    }
  }
  return (
    <button
      type='button'
      onClick={() => void click()}
      disabled={connecting}
      title={status?.detail || (off ? 'VPN off: click to connect' : 'VPN')}
      className={cn('flex h-7 cursor-pointer items-center gap-2.5 max-lg:h-[36px] rounded-md focus-ring hover:text-foreground', off && 'rounded bg-destructive px-3 font-semibold text-background hover:text-background')}
    >
      {(connecting || !off) && (
        <span className='flex w-4 justify-center'>
          {connecting ? <Spinner className='size-3' /> : <span aria-hidden='true' className={cn('state-dot', connected ? 'bg-success' : 'bg-muted-foreground')} />}
        </span>
      )}
      {off ? 'VPN off' : 'VPN'}
    </button>
  );
}

function Update() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const wasUpdating = useRef(false);
  const updating = status != null && ['waiting', 'applying', 'restarting'].includes(status.phase);

  function accept(next: UpdateStatus) {
    if (wasUpdating.current && next.phase === 'done') {
      window.location.reload();
      return;
    }
    wasUpdating.current = ['waiting', 'applying', 'restarting'].includes(next.phase);
    setStatus(next);
  }
  usePoll(async () => accept(await api.updateStatus()), updating ? 5_000 : 60_000);

  async function click() {
    setBusy(true);
    try {
      if (status?.available || (status?.phase === 'failed' && status.supported)) {
        accept(await api.applyUpdate());
        toast.success('Updating; running work goes on');
      } else {
        const next = await api.checkUpdate();
        accept(next);
        if (next.error) toast.error(next.error);
        else if (next.available) toast.success(next.commits_behind + ' new commits');
        else toast.success('Up to date');
      }
    } catch (error: any) {
      toast.error(error.message);
    } finally {
      setBusy(false);
    }
  }
  const working = busy || updating || status?.checking;
  const label = updating ? 'Updating' : status?.available ? `Update (${status.commits_behind})` : status?.phase === 'failed' ? 'Update failed' : null;
  return (
    <button
      type='button'
      onClick={() => void click()}
      disabled={Boolean(working)}
      aria-label={label ?? 'Check for updates'}
      title={status?.error || status?.unavailable_reason || label || 'Check for updates'}
      className={cn('flex h-7 min-w-7 cursor-pointer max-lg:h-[36px] max-lg:min-w-[36px] items-center justify-center gap-1.5 rounded-md px-1 focus-ring hover:bg-nav-hover hover:text-foreground', status?.available && 'text-success', status?.phase === 'failed' && 'text-warning')}
    >
      {working ? <Spinner className='size-3' /> : status?.available ? <ArrowUpCircle className='size-3.5' /> : status?.phase === 'failed' ? <AlertCircle className='size-3.5' /> : <RefreshCw className='size-4' />}
      {label}
    </button>
  );
}
