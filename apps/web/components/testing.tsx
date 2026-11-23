'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Award, CalendarCheck, Camera, Check, Clock, Hourglass, ShieldCheck, X } from 'lucide-react';
import {
  enrollmentStatusLabels, testingRules, type PointsSummary, type ProjectDetail, type Session, type TestCheckin, type TestEnrollment,
} from '@reviewlab/api/contracts';
import { api, errorMessage, formatDateTime, imageTypes, projectApi, projectPath, stageUploads, timeAgo } from '../lib/client';
import { cn } from '../lib/utils';
import { FileDrop, SubmitForm } from './forms';
import { Button, buttonVariants } from './ui/button';
import { Input, Textarea } from './ui/input';

const { days, testersNeeded, pointsPerDay, completionBonus, graceDays, freeMobileApps, mobilePublishCost, maxActiveTests, reviewWindowHours } = testingRules;
const panel = 'min-w-0 surface p-5 sm:p-[22px]';
const fullTest = days * pointsPerDay + completionBonus;
export const evidenceUrl = (id: string) => '/api/checkins/' + id + '/evidence';
export const pointsLabel = (value: number) => `${value} ${Math.abs(value) === 1 ? 'ponto' : 'pontos'}`;

type DayState = TestCheckin['state'] | 'missed' | 'today' | 'future' | 'closed';
const dayStyles: Record<DayState, { className: string; label: string; icon?: typeof Check }> = {
  approved: { className: 'border-status-done bg-status-done-muted text-status-done', label: 'aprovado', icon: Check },
  pending: { className: 'border-primary bg-primary-muted text-primary-strong', label: 'aguardando aprovação', icon: Hourglass },
  rejected: { className: 'border-status-open bg-status-open-muted text-status-open', label: 'recusado', icon: X },
  missed: { className: 'border-status-open/60 border-dashed text-status-open', label: 'sem evidência', icon: X },
  today: { className: 'border-primary border-2 text-primary-strong', label: 'hoje, falta enviar' },
  future: { className: 'border-dashed border-input text-muted-foreground', label: 'ainda não chegou' },
  closed: { className: 'border-dashed border-input text-muted-foreground opacity-60', label: 'teste encerrado' },
};

function dayState(enrollment: TestEnrollment, day: number): DayState {
  const checkin = enrollment.checkins.find(item => item.day === day);
  if (checkin) return checkin.state;
  if (enrollment.status !== 'active') return day < enrollment.today ? 'missed' : 'closed';
  return day < enrollment.today ? 'missed' : day === enrollment.today ? 'today' : 'future';
}

/** Grade dos 14 dias. Cada estado tem ícone além da cor, e o rótulo completo fica disponível para leitores de tela. */
export function DayGrid({ enrollment, compact = false }: { enrollment: TestEnrollment; compact?: boolean }) {
  return <ol aria-label={'Dias do teste de ' + enrollment.tester} className={cn('grid grid-cols-7 gap-1.5', compact ? 'max-w-[17rem]' : 'max-w-md')}>
    {Array.from({ length: days }, (_, index) => {
      const day = index + 1;
      const style = dayStyles[dayState(enrollment, day)];
      const Icon = style.icon;
      return <li key={day} title={`Dia ${day}: ${style.label}`}
        className={cn('flex aspect-square flex-col items-center justify-center rounded-md border font-mono leading-none', compact ? 'text-[10px]' : 'text-xs', style.className)}>
        <span>{day}</span>
        {Icon && <Icon size={compact ? 10 : 12} aria-hidden />}
        <span className="sr-only">{style.label}</span>
      </li>;
    })}
  </ol>;
}

function progress(enrollment: TestEnrollment) {
  const approved = enrollment.checkins.filter(item => item.state === 'approved').length;
  const pending = enrollment.checkins.filter(item => item.state === 'pending').length;
  return { approved, pending, day: Math.min(enrollment.today, days) };
}

export function RulesSummary() {
  return <ul className="grid gap-2 text-sm text-soft sm:grid-cols-2">
    <li className="flex gap-2"><Camera size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />Envie uma captura de tela do app por dia, durante {days} dias.</li>
    <li className="flex gap-2"><Award size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />Cada dia aprovado vale {pointsLabel(pointsPerDay)}. Ao concluir, você ganha mais {completionBonus}: {fullTest} no total.</li>
    <li className="flex gap-2"><CalendarCheck size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />Você pode faltar {graceDays} dia. Com duas faltas, o teste encerra e o bônus não é pago.</li>
    <li className="flex gap-2"><ShieldCheck size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />O dono tem {reviewWindowHours} h para recusar uma evidência. Depois disso, ela é aprovada automaticamente.</li>
  </ul>;
}

function CheckinForm({ projectId, session, onDone }: { projectId: string; session: Session; onDone: (message: string) => void }) {
  return <SubmitForm onSubmit={async data => {
    const file = data.get('checkin');
    if (!(file instanceof File) || !file.size) throw new Error('Selecione a captura de tela de hoje.');
    if (session.directUploads) await stageUploads(data, 'checkin', projectId);
    const { day } = await api<{ day: number }>(projectApi(projectId) + '/testing/checkins', data);
    onDone(`Evidência do dia ${day} enviada.`);
  }}>
    <FileDrop name="checkin" accept={imageTypes} max={1} icon={Camera} title="Captura de tela do app hoje" hint="PNG, JPEG ou WebP até 5 MB. Use uma imagem nova a cada dia." />
    <label className="grid gap-1.5 text-[13px] font-semibold">O que você testou hoje? (opcional)
      <Textarea name="note" maxLength={500} rows={2} placeholder="Ex.: Fiz login, criei uma tarefa e testei as notificações." />
    </label>
    <div><Button><Camera size={16} aria-hidden />Enviar evidência de hoje</Button></div>
  </SubmitForm>;
}

function TesterView({ detail, session, onChange }: { detail: ProjectDetail; session: Session; onChange: (message?: string) => void }) {
  const { project } = detail;
  const enrollment = detail.testing?.enrollments[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const android = project.platforms.includes('android');

  async function join() {
    setBusy(true);
    setError('');
    try {
      await api(projectApi(project.id) + '/testing/join', {});
      onChange('Você entrou no teste. Envie a primeira evidência hoje.');
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (!enrollment) {
    const full = (detail.testing?.testers ?? 0) >= testingRules.maxTestersPerApp;
    return <section className={cn(panel, 'flex flex-col gap-4')} aria-labelledby="join-test">
      <div>
        <h2 id="join-test" className="text-base font-semibold">Teste este app por {days} dias e ganhe até {pointsLabel(fullTest)}</h2>
        <p className="mt-1 text-sm text-muted-foreground">Os pontos permitem publicar mais apps mobile e colocam seus apps na frente da fila de testes.</p>
      </div>
      <RulesSummary />
      {android && <p className="rounded-md bg-muted p-3 text-[13px] text-soft">Para o Google Play contar você como testador, o dono precisa do seu e-mail de teste. Confira a aba <strong className="text-foreground">Testadores Android</strong>.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy || full || !session.user?.email_verified} onClick={() => void join()}>Entrar no teste de {days} dias</Button>
        {!session.user?.email_verified && <Link href="/perfil" className="text-sm font-semibold">Verifique seu e-mail para participar</Link>}
        {full && <span className="text-sm text-muted-foreground">Este app já tem testadores suficientes.</span>}
        <span className="text-xs text-muted-foreground">Até {maxActiveTests} testes ao mesmo tempo.</span>
      </div>
    </section>;
  }

  const { approved, pending, day } = progress(enrollment);
  const today = enrollment.checkins.find(item => item.day === enrollment.today);
  const rejected = enrollment.checkins.filter(item => item.state === 'rejected');
  return <section className={cn(panel, 'flex flex-col gap-5')} aria-labelledby="my-test">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="my-test" className="text-base font-semibold">Seu teste · {enrollmentStatusLabels[enrollment.status]}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{enrollment.status === 'active'
          ? `Dia ${day} de ${days} · ${pointsLabel(approved)} aprovados · ${pending} aguardando · ${enrollment.missed} de ${graceDays} falta permitida`
          : enrollment.status === 'completed' ? `Concluído com ${approved} dias aprovados. Você ganhou ${pointsLabel(approved * pointsPerDay + completionBonus)}.`
          : `Encerrado por faltas. Os ${pointsLabel(approved)} dos dias aprovados continuam com você.`}</p>
      </div>
      <Link href="/pontos" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Meus pontos</Link>
    </div>
    <DayGrid enrollment={enrollment} />
    {rejected.map(item => <p key={item.id} className="rounded-md bg-status-open-muted px-3 py-2 text-[13px] text-status-open">Dia {item.day} recusado: {item.reason}</p>)}
    {enrollment.status === 'active' && enrollment.today <= days && (today
      ? <p className="flex items-center gap-2 rounded-md bg-muted p-3 text-sm text-soft"><Clock size={16} aria-hidden />Evidência de hoje enviada. Volte amanhã para o dia {enrollment.today + 1 <= days ? enrollment.today + 1 : days}.</p>
      : <CheckinForm projectId={project.id} session={session} onDone={onChange} />)}
  </section>;
}

function ReviewCheckin({ item, tester, onChange }: { item: TestCheckin; tester: string; onChange: (message?: string) => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deadline = item.createdAt + reviewWindowHours * 3_600_000;

  async function decide(decision: 'approve' | 'reject') {
    setBusy(true);
    setError('');
    try {
      await api('/api/checkins/' + item.id + '/review', { decision, reason });
      onChange(decision === 'approve' ? `Dia ${item.day} de ${tester} aprovado.` : `Dia ${item.day} de ${tester} recusado.`);
    } catch (error) {
      setError(errorMessage(error));
      setBusy(false);
    }
  }

  return <li className="flex flex-wrap gap-4 border-t border-border py-4 first:border-t-0">
    <a href={evidenceUrl(item.id)} target="_blank" rel="noreferrer" className="shrink-0">
      <img src={evidenceUrl(item.id)} alt={`Evidência do dia ${item.day} de ${tester}`} loading="lazy" className="h-32 w-24 rounded-md border border-border bg-muted object-cover" />
    </a>
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <p className="text-sm"><strong className="font-semibold">{tester}</strong> · dia {item.day} · <time dateTime={new Date(item.createdAt).toISOString()}>{timeAgo(new Date(item.createdAt).toISOString())}</time></p>
      {item.note && <p className="text-sm wrap-anywhere text-soft">{item.note}</p>}
      <p className="text-xs text-muted-foreground">Aprovada automaticamente em {formatDateTime(new Date(deadline).toISOString())} se você não avaliar.</p>
      {rejecting ? <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Motivo da recusa" value={reason} onChange={event => setReason(event.target.value)} maxLength={300} placeholder="Ex.: A imagem não mostra o app" className="min-w-0 flex-[1_1_14rem]" />
        <Button variant="outline" size="sm" disabled={busy || !reason.trim()} onClick={() => void decide('reject')}>Recusar dia</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRejecting(false)}>Cancelar</Button>
      </div> : <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => void decide('approve')}><Check size={15} aria-hidden />Aprovar</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setRejecting(true)}>Recusar…</Button>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  </li>;
}

function OwnerView({ detail, onChange }: { detail: ProjectDetail; onChange: (message?: string) => void }) {
  const testing = detail.testing!;
  const active = testing.enrollments.filter(item => item.status === 'active');
  const completed = testing.enrollments.filter(item => item.status === 'completed').length;
  const pending = testing.enrollments.flatMap(enrollment => enrollment.checkins.filter(item => item.state === 'pending').map(item => ({ item, tester: enrollment.tester })));

  return <div className="flex flex-col gap-4">
    <dl className="grid gap-2 sm:grid-cols-3">
      {[['Testadores no teste', `${testing.testers} de ${testersNeeded}`], ['Concluíram os 14 dias', String(completed)], ['Evidências para avaliar', String(pending.length)]].map(([label, value]) =>
        <div key={label} className="flex flex-col gap-1 rounded-md surface px-4 py-3"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="font-mono text-lg font-semibold">{value}</dd></div>)}
    </dl>
    <section className={panel} aria-labelledby="pending-evidence">
      <h2 id="pending-evidence" className="text-base font-semibold">Evidências aguardando você</h2>
      <p className="mt-1 text-sm text-muted-foreground">Recuse só quando a imagem não mostrar o app em uso. Cada recusa conta como falta para o testador.</p>
      {pending.length ? <ul className="mt-3">{pending.map(({ item, tester }) => <ReviewCheckin key={item.id} item={item} tester={tester} onChange={onChange} />)}</ul>
        : <p className="mt-3 rounded-md bg-muted p-3 text-sm text-muted-foreground">Nenhuma evidência pendente.</p>}
    </section>
    <section className={panel} aria-labelledby="test-roster">
      <h2 id="test-roster" className="text-base font-semibold">Testadores</h2>
      {testing.enrollments.length ? <ul className="mt-3 divide-y divide-border">
        {testing.enrollments.map(enrollment => {
          const { approved, day } = progress(enrollment);
          return <li key={enrollment.id} className="flex flex-wrap items-center justify-between gap-3 py-3.5">
            <div className="min-w-0">
              <p className="text-sm font-semibold">{enrollment.tester}</p>
              <p className="text-xs text-muted-foreground">{enrollmentStatusLabels[enrollment.status]}{enrollment.status === 'active' ? ` · dia ${day} de ${days}` : ''} · {approved} dias aprovados · {enrollment.missed} {enrollment.missed === 1 ? 'falta' : 'faltas'}</p>
            </div>
            <DayGrid enrollment={enrollment} compact />
          </li>;
        })}
      </ul> : <p className="mt-3 rounded-md bg-muted p-3 text-sm text-muted-foreground">Ninguém entrou no teste ainda. Testadores que dão mais dias de teste veem seu app primeiro quando você também testa os apps deles.</p>}
      {active.length > 0 && active.length < testersNeeded && <p className="mt-3 text-xs text-muted-foreground">O Google Play pede {testersNeeded} testadores inscritos por {days} dias seguidos.</p>}
    </section>
  </div>;
}

export function TestingPanel({ detail, session, onChange }: { detail: ProjectDetail; session: Session; onChange: (message?: string) => void }) {
  return session.user?.id === detail.project.owner_id
    ? <OwnerView detail={detail} onChange={onChange} />
    : <TesterView detail={detail} session={session} onChange={onChange} />;
}

const reasonLabels = { checkin: 'Dia de teste aprovado', bonus: 'Bônus por concluir 14 dias', publish: 'Publicação de app mobile' } as const;

export function PointsOverview({ summary }: { summary: PointsSummary }) {
  const finished = summary.completed + summary.dropped;
  const tiles: Array<[string, string, string?]> = [
    ['Saldo', pointsLabel(summary.balance)],
    ['Aguardando aprovação', pointsLabel(summary.pending * pointsPerDay)],
    ['Dias de teste dados', String(summary.given), `Recebidos nos seus apps: ${summary.received}`],
    ['Testes concluídos', finished ? `${summary.completed} de ${finished}` : '—', finished ? `${Math.round(summary.completed / finished * 100)}% de conclusão` : undefined],
  ];
  const active = summary.enrollments.filter(item => item.status === 'active');
  const past = summary.enrollments.filter(item => item.status !== 'active');

  return <div className="grid gap-5">
    <div>
      <h1 className="text-[30px] leading-tight font-bold tracking-[-0.025em]">Pontos e reputação</h1>
      <p className="mt-1.5 max-w-2xl text-[15px] text-muted-foreground">Teste apps de outros devs para ganhar pontos. Quem dá mais dias de teste tem os próprios apps mostrados primeiro em Explorar.</p>
    </div>
    <dl className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
      {tiles.map(([label, value, hint]) => <div key={label} className="flex flex-col gap-1 surface px-4 py-3.5">
        <dt className="text-xs text-muted-foreground">{label}</dt><dd className="font-mono text-xl font-semibold">{value}</dd>
        {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
      </div>)}
    </dl>
    <section className={panel} aria-labelledby="publish-rules">
      <h2 id="publish-rules" className="text-base font-semibold">Publicar apps mobile</h2>
      <p className="mt-2 text-sm text-soft">{summary.freeMobileLeft
        ? `Você ainda tem ${summary.freeMobileLeft} de ${freeMobileApps} ${summary.freeMobileLeft === 1 ? 'app mobile gratuito' : 'apps mobile gratuitos'}.`
        : `Seus ${freeMobileApps} apps mobile gratuitos já foram usados.`}{' '}
        Depois deles, cada app Android ou iOS custa {pointsLabel(mobilePublishCost)}: os {testersNeeded} testadores × {days} dias que ele vai pedir. Projetos web continuam grátis.</p>
      <div className="mt-4"><RulesSummary /></div>
    </section>
    <section className={panel} aria-labelledby="active-tests">
      <h2 id="active-tests" className="text-base font-semibold">Testes em andamento <span className="font-mono text-xs text-muted-foreground">{active.length} / {maxActiveTests}</span></h2>
      {active.length ? <ul className="mt-3 divide-y divide-border">{active.map(enrollment => {
        const sent = enrollment.checkins.some(item => item.day === enrollment.today);
        return <li key={enrollment.id} className="flex flex-wrap items-center justify-between gap-3 py-3.5">
          <div className="min-w-0">
            <Link href={projectPath(enrollment.projectId) + '#teste'} className="text-sm font-semibold">{enrollment.projectName}</Link>
            <p className={cn('text-xs', sent ? 'text-muted-foreground' : 'font-semibold text-primary-strong')}>
              Dia {Math.min(enrollment.today, days)} de {days} · {sent ? 'evidência de hoje enviada' : 'envie a evidência de hoje'}</p>
          </div>
          <DayGrid enrollment={enrollment} compact />
        </li>;
      })}</ul> : <p className="mt-3 text-sm text-muted-foreground">Nenhum teste em andamento. <Link href="/" className="font-semibold">Encontre apps Android e iOS em Explorar</Link>.</p>}
      {past.length > 0 && <details className="mt-3 text-sm">
        <summary className="min-h-8 font-semibold text-soft">Testes anteriores · {past.length}</summary>
        <ul className="mt-2 grid gap-1.5">{past.map(item => <li key={item.id} className="flex justify-between gap-2">
          <Link href={projectPath(item.projectId)}>{item.projectName}</Link><span className="text-muted-foreground">{enrollmentStatusLabels[item.status]}</span>
        </li>)}</ul>
      </details>}
    </section>
    <section className={panel} aria-labelledby="points-history">
      <h2 id="points-history" className="text-base font-semibold">Extrato</h2>
      {summary.history.length ? <ul className="mt-3 divide-y divide-border">{summary.history.map(entry => <li key={entry.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
        <span className="min-w-0"><span className="block">{reasonLabels[entry.reason]}</span>
          <span className="block text-xs text-muted-foreground">{entry.projectName ?? 'Projeto removido'} · {timeAgo(new Date(entry.createdAt).toISOString())}</span></span>
        <span className={cn('font-mono font-semibold', entry.delta > 0 ? 'text-status-done' : 'text-status-open')}>{entry.delta > 0 ? '+' : ''}{entry.delta}</span>
      </li>)}</ul> : <p className="mt-3 text-sm text-muted-foreground">Seus pontos aparecem aqui quando o primeiro dia de teste for aprovado.</p>}
    </section>
  </div>;
}
