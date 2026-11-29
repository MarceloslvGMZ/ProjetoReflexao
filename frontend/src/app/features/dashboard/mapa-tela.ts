import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { filter, interval } from 'rxjs';
import { ApiService } from '../../core/api/api.service';
import { paraErroApi } from '../../core/api/erro-api';
import type { Onibus, ParadaRota, Rota } from '../../core/models';
import { PosicoesRealtimeService } from '../../core/realtime/posicoes-realtime.service';
import { SearchInput } from '../../shared/components/search-input/search-input';
import { CLASSE_BTN_PRIMARIO, CLASSE_BTN_SECUNDARIO } from '../../shared/ui';
import { textoAtualizadoHa } from './marcador-animacao';
import { MapaOperacional } from './mapa-operacional';
import { paraVeiculos, type PosicaoFrota } from './posicao-frota';
import {
  descreverEstimativa,
  filtrarFrota,
  juntarFrota,
  type OnibusNoMapa,
  type PontoRota,
  type TrajetoRota,
} from './tracado-rota';

/** Fallback HTTP só quando o canal em tempo real estiver fora. */
const INTERVALO_CONSULTA_MS = 5000;
/** Recalcula o caminho restante no máximo a cada 20s (ou se o ônibus andou ~80 m). */
const INTERVALO_RESTANTE_MS = 20_000;
const DESLOCAMENTO_RESTANTE_M = 80;

interface TrajetoApi {
  origem: TrajetoRota['origem'];
  destino: TrajetoRota['destino'];
  paradas?: TrajetoRota['paradas'];
  linha: TrajetoRota['linha'];
  distanciaMetros: number;
  duracaoSegundos: number;
  fonte: TrajetoRota['fonte'];
}

interface TrajetoRestante {
  linha: readonly PontoRota[];
  distanciaMetros: number;
  duracaoSegundos: number;
  fonte: TrajetoRota['fonte'];
}

@Component({
  selector: 'app-mapa-tela',
  imports: [RouterLink, MapaOperacional, SearchInput],
  templateUrl: './mapa-tela.html',
})
export class MapaTela {
  private readonly api = inject(ApiService);
  private readonly tempoReal = inject(PosicoesRealtimeService);
  private readonly destruir = inject(DestroyRef);
  protected readonly btnSecundario = CLASSE_BTN_SECUNDARIO;
  protected readonly btnPrimario = CLASSE_BTN_PRIMARIO;
  private readonly posicoes = signal<readonly PosicaoFrota[]>([]);
  protected readonly veiculos = computed(() => paraVeiculos(this.posicoes()));
  protected readonly erro = signal<string | null>(null);
  protected readonly consultado = signal(false);
  protected readonly termo = signal('');
  protected readonly soAoVivo = signal(false);
  protected readonly escolhido = signal<number | null>(null);
  protected readonly acompanhando = signal(false);
  protected readonly acompanhamentoPausado = signal(false);
  protected readonly trajetos = signal<readonly TrajetoRota[]>([]);
  protected readonly trajetoRestante = signal<TrajetoRestante | null>(null);
  protected readonly carregandoTrajeto = signal(false);
  protected readonly erroTrajeto = signal<string | null>(null);
  protected readonly menuAberto = signal(true);
  private readonly frota = signal<readonly OnibusNoMapa[]>([]);
  private readonly agora = signal(Date.now());
  private restanteEmVoo = false;
  private ultimoRestanteEm = 0;
  private ultimaPosRestante: { latitude: number; longitude: number } | null = null;

  protected readonly filtrados = computed(() => {
    const consulta = this.termo().trim().toLocaleLowerCase('pt-BR');
    const vivos = new Set(this.veiculos().map((veiculo) => veiculo.id));
    const porTexto = new Set(filtrarFrota(this.frota(), this.termo()).map((veiculo) => veiculo.id));
    if (consulta) {
      for (const veiculo of this.veiculos()) {
        if (veiculo.motorista.toLocaleLowerCase('pt-BR').includes(consulta)) porTexto.add(veiculo.id);
      }
    }
    return this.frota().filter((veiculo) => {
      if (this.soAoVivo() && !vivos.has(veiculo.id)) return false;
      return porTexto.has(veiculo.id);
    });
  });
  protected readonly podeAcompanhar = computed(() => {
    const id = this.escolhido();
    return id !== null && this.veiculos().some((veiculo) => veiculo.id === id);
  });
  protected readonly seguirId = computed(() => (this.acompanhando() ? this.escolhido() : null));
  protected readonly linhaRestante = computed(() => this.trajetoRestante()?.linha ?? []);
  protected readonly veiculoEscolhido = computed(() => {
    const id = this.escolhido();
    return id === null ? null : (this.veiculos().find((veiculo) => veiculo.id === id) ?? null);
  });
  protected readonly statusMapa = computed(() => {
    const veiculo = this.veiculoEscolhido();
    const trajeto = this.trajetos()[0] ?? null;
    const restante = this.trajetoRestante();
    if (!veiculo && !trajeto) return null;
    return {
      placa: veiculo?.placa ?? null,
      rota: trajeto?.nome ?? veiculo?.rota ?? null,
      motorista: veiculo?.motorista ?? null,
      estimativa: restante
        ? descreverEstimativa(restante)
        : trajeto
          ? descreverEstimativa(trajeto)
          : null,
      estimativaRestante: !!restante,
      atualizado: veiculo ? textoAtualizadoHa(veiculo.atualizadoEm, this.agora()) : null,
      acompanhando: this.acompanhando(),
      pausado: this.acompanhamentoPausado(),
    };
  });

  constructor() {
    void this.carregarFrota();
    void this.atualizar();
    this.ligarTempoReal();
    interval(1000)
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.agora.set(Date.now()));
    interval(INTERVALO_CONSULTA_MS)
      .pipe(
        filter(() => !this.tempoReal.conectado()),
        takeUntilDestroyed(),
      )
      .subscribe(() => void this.atualizar());
  }

  private ligarTempoReal(): void {
    this.tempoReal.conectar();
    const limparSnapshot = this.tempoReal.aoSnapshot((lista) => this.aplicarPosicoes(lista));
    const limparAtualizacao = this.tempoReal.aoAtualizar((posicao) => {
      this.aplicarPosicoes([
        ...this.posicoes().filter((item) => item.onibusId !== posicao.onibusId),
        posicao,
      ]);
    });
    const limparRemocao = this.tempoReal.aoRemover((onibusId) => {
      this.aplicarPosicoes(this.posicoes().filter((item) => item.onibusId !== onibusId));
    });
    this.destruir.onDestroy(() => {
      limparSnapshot();
      limparAtualizacao();
      limparRemocao();
    });
  }

  private aplicarPosicoes(lista: readonly PosicaoFrota[]): void {
    this.posicoes.set(lista);
    const veiculos = paraVeiculos(lista);
    const seguido = this.escolhido();
    if (
      (this.acompanhando() || this.acompanhamentoPausado()) &&
      (seguido === null || !veiculos.some((veiculo) => veiculo.id === seguido))
    ) {
      this.acompanhando.set(false);
      this.acompanhamentoPausado.set(false);
      this.limparRestante();
    }
    this.erro.set(null);
    this.consultado.set(true);
    void this.atualizarTrajetoRestante();
  }

  protected alternarMenu(): void {
    this.menuAberto.update((aberto) => !aberto);
  }

  protected alternarSoAoVivo(): void {
    this.soAoVivo.update((ativo) => !ativo);
  }

  protected nomesDasRotas(veiculo: OnibusNoMapa): string {
    return veiculo.rotas.map((rota) => rota.nome).join(', ');
  }

  protected quemCompartilha(onibusId: number): string | null {
    return this.veiculos().find((veiculo) => veiculo.id === onibusId)?.motorista ?? null;
  }

  protected escolher(id: number): void {
    if (this.escolhido() === id) {
      this.escolhido.set(null);
      this.acompanhando.set(false);
      this.acompanhamentoPausado.set(false);
      this.trajetos.set([]);
      this.erroTrajeto.set(null);
      this.limparRestante();
      return;
    }
    this.escolhido.set(id);
    this.acompanhando.set(false);
    this.acompanhamentoPausado.set(false);
    this.limparRestante();
    void this.carregarTrajeto(id);
  }

  /** Clique no mapa: seleciona o ônibus e começa a acompanhar se ele estiver transmitindo. */
  protected aoClicarVeiculoNoMapa(id: number): void {
    if (this.escolhido() !== id) {
      this.escolhido.set(id);
      this.limparRestante();
      void this.carregarTrajeto(id);
    }
    const transmitindo = this.veiculos().some((veiculo) => veiculo.id === id);
    this.acompanhamentoPausado.set(false);
    this.acompanhando.set(transmitindo);
    if (transmitindo) void this.atualizarTrajetoRestante(true);
  }

  protected alternarAcompanhar(): void {
    if (!this.podeAcompanhar()) {
      this.acompanhando.set(false);
      this.acompanhamentoPausado.set(false);
      this.limparRestante();
      return;
    }
    if (this.acompanhando()) {
      this.pararAcompanhar();
      return;
    }
    this.acompanhamentoPausado.set(false);
    this.acompanhando.set(true);
    void this.atualizarTrajetoRestante(true);
  }

  protected pararAcompanhar(): void {
    this.acompanhando.set(false);
    this.acompanhamentoPausado.set(false);
    this.limparRestante();
  }

  protected retomarAcompanhar(): void {
    if (!this.podeAcompanhar()) return;
    this.acompanhamentoPausado.set(false);
    this.acompanhando.set(true);
    void this.atualizarTrajetoRestante(true);
  }

  protected aoInterromperSeguir(): void {
    if (!this.acompanhando()) return;
    this.acompanhando.set(false);
    this.acompanhamentoPausado.set(true);
  }

  private limparRestante(): void {
    this.trajetoRestante.set(null);
    this.ultimoRestanteEm = 0;
    this.ultimaPosRestante = null;
  }

  private async carregarFrota(): Promise<void> {
    try {
      const [onibus, rotas] = await Promise.all([
        this.api.get<Onibus[]>('/onibus'),
        this.api.get<Rota[]>('/rotas'),
      ]);
      this.frota.set(juntarFrota(onibus, rotas));
    } catch (falha) {
      this.erro.set(paraErroApi(falha).mensagens.join(' '));
    }
  }

  private async carregarTrajeto(onibusId: number): Promise<void> {
    const rotas = this.frota().find((veiculo) => veiculo.id === onibusId)?.rotas ?? [];
    if (rotas.length === 0) {
      this.trajetos.set([]);
      this.erroTrajeto.set('Este ônibus não tem rota ativa para desenhar.');
      return;
    }
    this.carregandoTrajeto.set(true);
    this.erroTrajeto.set(null);
    try {
      const desenhos = await Promise.all(rotas.map((rota) => this.buscarTrajeto(rota)));
      if (this.escolhido() !== onibusId) return;
      this.trajetos.set(desenhos);
      if (this.acompanhando()) void this.atualizarTrajetoRestante(true);
    } catch (falha) {
      if (this.escolhido() !== onibusId) return;
      this.trajetos.set([]);
      this.erroTrajeto.set(paraErroApi(falha).mensagens.join(' '));
    } finally {
      if (this.escolhido() === onibusId) this.carregandoTrajeto.set(false);
    }
  }

  private async buscarTrajeto(rota: Rota): Promise<TrajetoRota> {
    const paradas = rota.paradas ?? [];
    const ida = paradas.filter((parada) => parada.sentido !== 'VOLTA');
    const volta = paradas.filter((parada) => parada.sentido === 'VOLTA');
    const marcadoresIda = ida.filter((parada) => parada.tipo !== 'PASSAGEM').map(paraPonto);
    const marcadoresVolta = volta.filter((parada) => parada.tipo !== 'PASSAGEM').map(paraPonto);
    const trajeto = await this.api.get<TrajetoApi>('/rotas/trajeto', {
      origem: rota.origem,
      destino: rota.destino,
      paradas: JSON.stringify(ida.map((ponto) => ({ ...paraPonto(ponto), sentido: 'IDA' }))),
    });
    if (volta.length === 0) {
      return {
        ...trajeto,
        paradas: marcadoresIda,
        linhaVolta: [...trajeto.linha].reverse(),
        volta: [...marcadoresIda].reverse(),
        voltaEspelhada: true,
        rotaId: rota.id,
        nome: rota.nome,
      };
    }
    const retorno = await this.api.get<TrajetoApi>('/rotas/trajeto', {
      origem: rota.destino,
      destino: rota.origem,
      paradas: JSON.stringify(volta.map((ponto) => ({ ...paraPonto(ponto), sentido: 'IDA' }))),
    });
    return {
      ...trajeto,
      paradas: marcadoresIda,
      linhaVolta: retorno.linha,
      volta: marcadoresVolta,
      voltaEspelhada: false,
      duracaoVoltaSegundos: retorno.duracaoSegundos,
      distanciaVoltaMetros: retorno.distanciaMetros,
      fonteVolta: retorno.fonte,
      rotaId: rota.id,
      nome: rota.nome,
    };
  }

  /** Recalcula o caminho pelas ruas a partir da posição atual até o destino da rota. */
  private async atualizarTrajetoRestante(forcar = false): Promise<void> {
    if (!this.acompanhando()) return;
    const veiculo = this.veiculoEscolhido();
    const planejado = this.trajetos()[0];
    if (!veiculo || !planejado?.destino) return;

    const agora = Date.now();
    const moveu =
      !this.ultimaPosRestante ||
      distanciaAproxMetros(this.ultimaPosRestante, veiculo) >= DESLOCAMENTO_RESTANTE_M;
    if (!forcar && this.restanteEmVoo) return;
    if (!forcar && agora - this.ultimoRestanteEm < INTERVALO_RESTANTE_MS && !moveu) return;

    this.restanteEmVoo = true;
    this.ultimoRestanteEm = agora;
    this.ultimaPosRestante = { latitude: veiculo.latitude, longitude: veiculo.longitude };
    const onibusId = veiculo.id;
    try {
      const destino = planejado.destino;
      const resposta = await this.api.get<TrajetoApi>('/rotas/trajeto', {
        pontos: JSON.stringify([
          { nome: 'Posição atual', latitude: veiculo.latitude, longitude: veiculo.longitude },
          { nome: destino.nome, latitude: destino.latitude, longitude: destino.longitude },
        ]),
      });
      if (this.escolhido() !== onibusId || !this.acompanhando()) return;
      this.trajetoRestante.set({
        linha: resposta.linha,
        distanciaMetros: resposta.distanciaMetros,
        duracaoSegundos: resposta.duracaoSegundos,
        fonte: resposta.fonte,
      });
    } catch {
      /* Mantém o último restante conhecido; a rota planejada continua no mapa. */
    } finally {
      this.restanteEmVoo = false;
    }
  }

  private async atualizar(): Promise<void> {
    try {
      const lista = await this.api.get<PosicaoFrota[]>('/posicoes');
      this.aplicarPosicoes(lista);
    } catch (falha) {
      this.erro.set(paraErroApi(falha).mensagens.join(' '));
      this.consultado.set(true);
    }
  }
}

function paraPonto(parada: ParadaRota): PontoRota {
  return { nome: parada.nome, latitude: parada.latitude, longitude: parada.longitude };
}

function distanciaAproxMetros(
  de: { latitude: number; longitude: number },
  para: { latitude: number; longitude: number },
): number {
  const metrosPorGrauLat = 111_320;
  const metrosPorGrauLng = Math.max(1, 111_320 * Math.cos((de.latitude * Math.PI) / 180));
  const dLat = (para.latitude - de.latitude) * metrosPorGrauLat;
  const dLng = (para.longitude - de.longitude) * metrosPorGrauLng;
  return Math.hypot(dLat, dLng);
}
