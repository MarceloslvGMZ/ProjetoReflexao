import {
  afterNextRender,
  Component,
  effect,
  ElementRef,
  inject,
  input,
  NgZone,
  OnDestroy,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  GeoJSONSource,
  LngLatBounds,
  Map as MapaGl,
  Marker,
  NavigationControl,
  setWorkerUrl,
} from 'maplibre-gl';
import { COR_IDA, COR_RESTANTE, COR_VOLTA, DESLOCAMENTO_VOLTA_M, deslocarPontos } from '../../shared/trajeto-visual';
import { DURACAO_ANIMACAO_MS, interpolar } from './marcador-animacao';
import { gravarVistaMapa, lerVistaMapa } from './mapa-vista';
import { fichaDoVeiculo, type VeiculoMapa } from './posicao-frota';
import type { PontoRota, TrajetoRota } from './tracado-rota';

/** Um nível abaixo do zoom máximo (19): rua bem próxima do ônibus. */
const ZOOM_ACOMPANHAR = 18;
const ESTILO_MAPA = 'https://tiles.openfreemap.org/styles/liberty';
const FONTE_IDA = 'rota-ida';
const FONTE_VOLTA = 'rota-volta';
const FONTE_RESTANTE = 'rota-restante';

let workerPronto = false;

@Component({
  selector: 'app-mapa-operacional',
  templateUrl: './mapa-operacional.html',
  host: { class: 'relative z-0 block h-full w-full bg-slate-100' },
})
export class MapaOperacional implements OnDestroy {
  readonly veiculos = input<readonly VeiculoMapa[]>([]);
  readonly trajetos = input<readonly TrajetoRota[]>([]);
  /** Linha da posição atual até o destino, recalculada em tempo real. */
  readonly linhaRestante = input<readonly PontoRota[]>([]);
  /** Quando informado, a câmera acompanha esse ônibus a cada atualização. */
  readonly seguirId = input<number | null>(null);
  /** A tela cheia abre o mapa mesmo antes de chegar a primeira posição. */
  readonly iniciarVazio = input(false);
  /** No painel o mapa só mostra a frota. Arrastar e ampliar ficam na tela cheia. */
  readonly interativo = input(false);
  /** Usuário arrastou o mapa enquanto o acompanhamento estava ativo. */
  readonly seguirInterrompido = output<void>();
  /** Clique no marcador ou na ficha do ônibus. */
  readonly veiculoClicado = output<number>();

  private readonly zona = inject(NgZone);
  private readonly superficie = viewChild.required<ElementRef<HTMLElement>>('superficie');
  private readonly fichasAbertas = signal<ReadonlySet<number>>(new Set());
  private mapa: MapaGl | null = null;
  private readonly marcadores = new Map<number, Marker>();
  private readonly animacoes = new Map<number, number>();
  private observador: ResizeObserver | null = null;
  /** Já existe um enquadramento persistido; novas posições não movem a câmera. */
  private enquadrou = false;
  private camadasProntas = false;
  private assinaturaFichas = '';
  private assinaturaRota = '';
  private assinaturaRestante = '';
  private ultimoSeguirId: number | null = null;

  constructor() {
    afterNextRender(() => this.desenhar());

    effect(() => {
      this.veiculos();
      this.trajetos();
      this.linhaRestante();
      this.seguirId();
      this.fichasAbertas();
      this.desenhar();
    });
  }

  ngOnDestroy(): void {
    for (const id of this.animacoes.keys()) this.cancelarAnimacao(id);
    this.observador?.disconnect();
    this.mapa?.remove();
  }

  private desenhar(): void {
    const mapa = this.garantirMapa();
    if (!mapa) return;
    this.desenharVeiculos(mapa);
    this.desenharRotas(mapa);
    this.desenharRestante();
  }

  private desenharVeiculos(mapa: MapaGl): void {
    const veiculos = this.veiculos().filter((veiculo) => !veiculo.desatualizada);
    const abertas = this.fichasAbertas();
    const presentes = new Set(veiculos.map((veiculo) => veiculo.id));

    for (const [id, marcador] of this.marcadores) {
      if (presentes.has(id)) continue;
      this.cancelarAnimacao(id);
      marcador.remove();
      this.marcadores.delete(id);
    }

    for (const veiculo of veiculos) {
      const existente = this.marcadores.get(veiculo.id);
      if (!existente) {
        const marcador = new Marker({
          element: this.criarElementoMarcador(veiculo, abertas.has(veiculo.id)),
          anchor: 'center',
        })
          .setLngLat([veiculo.longitude, veiculo.latitude])
          .addTo(mapa);
        this.marcadores.set(veiculo.id, marcador);
        continue;
      }

      const atual = existente.getLngLat();
      const mudou =
        Math.abs(atual.lat - veiculo.latitude) > 1e-7 || Math.abs(atual.lng - veiculo.longitude) > 1e-7;
      if (mudou) {
        this.animarMarcador(
          existente,
          veiculo.id,
          { latitude: atual.lat, longitude: atual.lng },
          { latitude: veiculo.latitude, longitude: veiculo.longitude },
        );
      }
    }

    const assinaturaFichas = veiculos
      .map((veiculo) => `${veiculo.id}:${abertas.has(veiculo.id)}:${veiculo.rota}:${veiculo.motorista}`)
      .join('|');
    if (assinaturaFichas !== this.assinaturaFichas) {
      this.assinaturaFichas = assinaturaFichas;
      for (const veiculo of veiculos) {
        const marcador = this.marcadores.get(veiculo.id);
        const ficha = marcador?.getElement().querySelector('.marcador-ficha');
        if (ficha) ficha.innerHTML = fichaDoVeiculo(veiculo, abertas.has(veiculo.id));
      }
    }

    const seguir = this.seguirId();
    if (seguir !== null) {
      const alvo = veiculos.find((veiculo) => veiculo.id === seguir);
      if (alvo) {
        const acabouDeAtivar = this.ultimoSeguirId !== seguir;
        this.ultimoSeguirId = seguir;
        if (acabouDeAtivar) {
          mapa.easeTo({
            center: [alvo.longitude, alvo.latitude],
            zoom: ZOOM_ACOMPANHAR,
            duration: 600,
          });
        } else {
          mapa.easeTo({
            center: [alvo.longitude, alvo.latitude],
            duration: 600,
          });
        }
        this.enquadrou = true;
        return;
      }
    } else {
      this.ultimoSeguirId = null;
    }

    if (this.trajetos().length > 0 || veiculos.length === 0 || this.enquadrou) return;
    this.enquadrar(
      mapa,
      veiculos.map((veiculo) => [veiculo.longitude, veiculo.latitude]),
      32,
      16,
    );
    this.enquadrou = true;
    this.lembrar(mapa);
  }

  private criarElementoMarcador(veiculo: VeiculoMapa, aberta: boolean): HTMLElement {
    const raiz = document.createElement('div');
    raiz.className = this.interativo() ? 'marcador-onibus' : 'marcador-onibus mapa-parado';
    const ficha = document.createElement('div');
    ficha.className = 'marcador-ficha';
    ficha.innerHTML = fichaDoVeiculo(veiculo, aberta);
    const ponto = document.createElement('span');
    ponto.className = 'ponto-onibus';
    raiz.append(ficha, ponto);
    if (this.interativo()) {
      raiz.addEventListener('click', (evento) => {
        evento.preventDefault();
        evento.stopPropagation();
        this.zona.run(() => this.emitirSelecao(veiculo.id));
      });
    }
    return raiz;
  }

  private animarMarcador(
    marcador: Marker,
    id: number,
    de: { latitude: number; longitude: number },
    para: { latitude: number; longitude: number },
  ): void {
    this.cancelarAnimacao(id);
    const inicio = performance.now();
    const passo = (agora: number) => {
      const progresso = (agora - inicio) / DURACAO_ANIMACAO_MS;
      const ponto = interpolar(de, para, progresso);
      marcador.setLngLat([ponto.longitude, ponto.latitude]);
      if (progresso < 1) {
        this.animacoes.set(id, requestAnimationFrame(passo));
        return;
      }
      this.animacoes.delete(id);
      marcador.setLngLat([para.longitude, para.latitude]);
    };
    this.animacoes.set(id, requestAnimationFrame(passo));
  }

  private cancelarAnimacao(id: number): void {
    const quadro = this.animacoes.get(id);
    if (quadro === undefined) return;
    cancelAnimationFrame(quadro);
    this.animacoes.delete(id);
  }

  private desenharRotas(mapa: MapaGl): void {
    if (!this.camadasProntas) return;
    const trajetos = this.trajetos();
    const temRestante = this.linhaRestante().length >= 2;
    const assinatura =
      trajetos
        .map(
          (trajeto) =>
            `${trajeto.rotaId}:${trajeto.linha.length}:${trajeto.linhaVolta?.length ?? 0}:${trajeto.duracaoSegundos}`,
        )
        .join('|') + `|r:${temRestante ? 1 : 0}`;
    if (assinatura === this.assinaturaRota) return;
    this.assinaturaRota = assinatura;

    const ida = colecaoDasRotas(trajetos, 'ida');
    const volta = colecaoDasRotas(trajetos, 'volta');
    definirFonte(mapa, FONTE_IDA, ida);
    definirFonte(mapa, FONTE_VOLTA, volta);
    const opacidadePlano = temRestante ? 0.35 : 0.9;
    mapa.setPaintProperty(FONTE_IDA, 'line-opacity', opacidadePlano);
    mapa.setPaintProperty(FONTE_VOLTA, 'line-opacity', opacidadePlano);

    const coordenadas = [...coordenadasDaColecao(ida), ...coordenadasDaColecao(volta)];
    if (coordenadas.length === 0) return;
    if (this.seguirId() !== null) return;
    this.enquadrar(mapa, coordenadas, 48, 15);
    this.enquadrou = true;
  }

  private desenharRestante(): void {
    const mapa = this.mapa;
    if (!mapa || !this.camadasProntas) return;
    const linha = this.linhaRestante();
    const assinatura = linha.map((ponto) => `${ponto.latitude.toFixed(5)},${ponto.longitude.toFixed(5)}`).join('|');
    if (assinatura === this.assinaturaRestante) return;
    this.assinaturaRestante = assinatura;
    definirFonte(mapa, FONTE_RESTANTE, colecaoDaLinha(linha, 0));
  }

  /** Sem vista salva e sem veículos, o mapa ainda não é criado. */
  private garantirMapa(): MapaGl | null {
    if (this.mapa) return this.mapa;
    const vista = lerVistaMapa();
    if (!vista && this.veiculos().length === 0 && this.trajetos().length === 0 && !this.iniciarVazio()) return null;

    garantirWorker();
    const elemento = this.superficie().nativeElement;
    const interativo = this.interativo();
    const mapa = new MapaGl({
      container: elemento,
      style: ESTILO_MAPA,
      center: vista ? [vista.longitude, vista.latitude] : [-48.953, -16.328],
      zoom: vista?.zoom ?? 12,
      minZoom: 3,
      maxZoom: 19,
      maxBounds: [
        [-180, -85],
        [180, 85],
      ],
      interactive: interativo,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      renderWorldCopies: false,
      attributionControl: { compact: true },
    });
    if (interativo) {
      mapa.addControl(new NavigationControl({ showCompass: false }), 'top-left');
      mapa.on('dragstart', () => {
        if (this.seguirId() === null) return;
        this.zona.run(() => this.seguirInterrompido.emit());
      });
    }
    mapa.on('moveend', () => this.lembrar(mapa));
    mapa.on('load', () => {
      this.prepararCamadas(mapa);
      this.desenhar();
    });
    this.observador = new ResizeObserver(() => mapa.resize());
    this.observador.observe(elemento);

    if (vista) this.enquadrou = true;
    this.mapa = mapa;
    requestAnimationFrame(() => mapa.resize());
    return mapa;
  }

  private prepararCamadas(mapa: MapaGl): void {
    if (this.camadasProntas) return;
    adicionarLinha(mapa, FONTE_IDA, COR_IDA, 5);
    adicionarLinha(mapa, FONTE_VOLTA, COR_VOLTA, 5);
    adicionarLinha(mapa, FONTE_RESTANTE, COR_RESTANTE, 6);
    this.camadasProntas = true;
    this.assinaturaRota = '';
    this.assinaturaRestante = '';
  }

  private enquadrar(
    mapa: MapaGl,
    coordenadas: readonly [number, number][],
    padding: number,
    maxZoom: number,
  ): void {
    if (coordenadas.length === 0) return;
    const limites = new LngLatBounds(coordenadas[0], coordenadas[0]);
    for (const ponto of coordenadas) limites.extend(ponto);
    mapa.fitBounds(limites, { padding, maxZoom });
  }

  private emitirSelecao(id: number): void {
    this.fichasAbertas.update(() => new Set([id]));
    this.veiculoClicado.emit(id);
  }

  private lembrar(mapa: MapaGl): void {
    const centro = mapa.getCenter();
    gravarVistaMapa({ latitude: centro.lat, longitude: centro.lng, zoom: mapa.getZoom() });
  }
}

function garantirWorker(): void {
  if (workerPronto) return;
  setWorkerUrl(new URL('maplibre-gl-worker.mjs', document.baseURI).href);
  workerPronto = true;
}

function adicionarLinha(mapa: MapaGl, id: string, cor: string, largura: number): void {
  mapa.addSource(id, { type: 'geojson', data: colecaoVazia() });
  mapa.addLayer({
    id,
    type: 'line',
    source: id,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': cor, 'line-width': largura, 'line-opacity': 0.9 },
  });
}

function definirFonte(mapa: MapaGl, id: string, dados: GeoJSON.FeatureCollection<GeoJSON.LineString>): void {
  const fonte = mapa.getSource(id);
  if (fonte instanceof GeoJSONSource) void fonte.setData(dados);
}

function colecaoVazia(): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return { type: 'FeatureCollection', features: [] };
}

function colecaoDasRotas(
  trajetos: readonly TrajetoRota[],
  sentido: 'ida' | 'volta',
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
  for (const trajeto of trajetos) {
    const linha = sentido === 'ida' ? trajeto.linha : (trajeto.linhaVolta ?? []);
    const colecao = colecaoDaLinha(linha, sentido === 'volta' ? DESLOCAMENTO_VOLTA_M : 0);
    features.push(...colecao.features);
  }
  return { type: 'FeatureCollection', features };
}

function colecaoDaLinha(
  linha: readonly { nome?: string; latitude: number; longitude: number }[],
  metros: number,
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  const pontos = deslocarPontos(
    linha.map((ponto) => ({ nome: ponto.nome ?? '', latitude: ponto.latitude, longitude: ponto.longitude })),
    metros,
  );
  if (pontos.length < 2) return colecaoVazia();
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: pontos.map((ponto) => [ponto.longitude, ponto.latitude]),
        },
      },
    ],
  };
}

function coordenadasDaColecao(
  colecao: GeoJSON.FeatureCollection<GeoJSON.LineString>,
): [number, number][] {
  return colecao.features.flatMap((feature) =>
    feature.geometry.coordinates.map((ponto) => [ponto[0], ponto[1]] as [number, number]),
  );
}
