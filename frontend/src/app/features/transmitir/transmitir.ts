import { Component, HostListener, OnDestroy, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../core/api/api.service';
import { paraErroApi } from '../../core/api/erro-api';
import { PosicoesRealtimeService } from '../../core/realtime/posicoes-realtime.service';
import type { Onibus } from '../../core/models';
import { PageHeader } from '../../shared/components/page-header/page-header';
import { deveEnviarPorMovimento, deveEnviarPosicao } from './envio-posicao';

interface Leitura {
  latitude: number;
  longitude: number;
}

@Component({
  selector: 'app-transmitir',
  imports: [FormsModule, PageHeader],
  templateUrl: './transmitir.html',
})
export class Transmitir implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly tempoReal = inject(PosicoesRealtimeService);
  private relogio: number | null = null;
  private ultimoEnvio: number | null = null;
  private ultimaEnviada: Leitura | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  protected readonly onibus = signal<Onibus[]>([]);
  protected readonly onibusId = signal<number | null>(null);
  protected readonly carregando = signal(true);
  protected readonly compartilhando = signal(false);
  protected readonly erro = signal<string | null>(null);
  protected readonly leitura = signal<Leitura | null>(null);
  protected readonly envio = signal<'aguardando' | 'enviado' | 'falhou'>('aguardando');
  protected readonly telaTravada = signal(false);

  constructor() {
    this.tempoReal.conectar();
    void this.carregar();
  }

  ngOnDestroy(): void {
    this.parar();
  }

  @HostListener('document:visibilitychange')
  protected aoMudarVisibilidade(): void {
    if (document.visibilityState === 'visible' && this.compartilhando()) {
      void this.ativarWakeLock();
    }
  }

  protected async carregar(): Promise<void> {
    try {
      const lista = await this.api.get<Onibus[]>('/onibus');
      this.onibus.set(lista);
      this.onibusId.set(lista[0]?.id ?? null);
    } catch (erro) {
      this.erro.set(paraErroApi(erro).mensagens.join(' '));
    } finally {
      this.carregando.set(false);
    }
  }

  protected compartilhar(): void {
    const id = this.onibusId();
    if (id === null || this.compartilhando()) return;
    if (!navigator.geolocation) {
      this.erro.set('Este navegador não informa a localização.');
      return;
    }

    this.erro.set(null);
    this.envio.set('aguardando');
    this.tempoReal.conectar();
    this.relogio = navigator.geolocation.watchPosition(
      (posicao) => void this.receber(id, posicao.coords.latitude, posicao.coords.longitude),
      (falha) => {
        this.parar();
        this.erro.set(mensagemDaPermissao(falha));
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
    this.compartilhando.set(true);
    void this.ativarWakeLock();
  }

  protected parar(): void {
    const id = this.onibusId();
    const estavaCompartilhando = this.compartilhando();
    if (this.relogio !== null) navigator.geolocation.clearWatch(this.relogio);
    this.relogio = null;
    this.ultimoEnvio = null;
    this.ultimaEnviada = null;
    this.compartilhando.set(false);
    void this.liberarWakeLock();
    if (estavaCompartilhando && id !== null) void this.retirarDoMapa(id);
  }

  private async ativarWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator)) {
      this.telaTravada.set(false);
      return;
    }
    try {
      await this.liberarWakeLock();
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
        this.telaTravada.set(false);
      });
      this.telaTravada.set(true);
    } catch {
      this.telaTravada.set(false);
    }
  }

  private async liberarWakeLock(): Promise<void> {
    const atual = this.wakeLock;
    this.wakeLock = null;
    this.telaTravada.set(false);
    if (!atual) return;
    try {
      await atual.release();
    } catch {
      /* já liberado */
    }
  }

  private async retirarDoMapa(onibusId: number): Promise<void> {
    try {
      const viaWs = await this.tempoReal.encerrarPosicao(onibusId);
      if (!viaWs) await this.api.enviar('DELETE', `/onibus/${onibusId}/posicoes`);
    } catch (erro) {
      this.erro.set(paraErroApi(erro).mensagens.join(' '));
    }
  }

  private async receber(onibusId: number, latitude: number, longitude: number): Promise<void> {
    const atual = { latitude, longitude };
    this.leitura.set(atual);
    const agora = Date.now();
    const porTempo = deveEnviarPosicao(this.ultimoEnvio, agora);
    const porMovimento = deveEnviarPorMovimento(this.ultimaEnviada, atual);
    if (!porTempo && !porMovimento) return;

    this.ultimoEnvio = agora;
    this.ultimaEnviada = atual;
    try {
      const viaWs = await this.tempoReal.enviarPosicao(onibusId, latitude, longitude);
      if (!viaWs) {
        await this.api.enviar('POST', `/onibus/${onibusId}/posicoes`, { latitude, longitude });
      }
      this.envio.set('enviado');
      this.erro.set(null);
    } catch (erro) {
      this.envio.set('falhou');
      this.erro.set(paraErroApi(erro).mensagens.join(' '));
    }
  }
}

function mensagemDaPermissao(falha: GeolocationPositionError): string {
  if (falha.code === falha.PERMISSION_DENIED) {
    return 'O compartilhamento não começou. Autorize a localização nas configurações do navegador.';
  }
  return 'Não foi possível ler a localização deste celular.';
}
