import { Injectable } from '@nestjs/common';
import { OnibusRepository } from '../../onibus/domain/onibus.repository.js';
import { PessoaRepository } from '../../pessoas/domain/pessoa.repository.js';
import { RotaRepository } from '../../rotas/domain/rota.repository.js';
import { UsuarioRepository } from '../../usuarios/domain/usuario.repository.js';
import { posicaoDesatualizada } from '../domain/posicao.js';
import { PosicaoRepository } from '../domain/posicao.repository.js';
import { PosicaoDaFrota } from './registrar-posicao.use-case.js';

@Injectable()
export class ListarPosicoesUseCase {
  constructor(
    private readonly posicoes: PosicaoRepository,
    private readonly onibus: OnibusRepository,
    private readonly rotas: RotaRepository,
    private readonly pessoas: PessoaRepository,
    private readonly usuarios: UsuarioRepository,
  ) {}

  async executar(agora = new Date()): Promise<PosicaoDaFrota[]> {
    const [posicoes, frota, rotas, pessoas, usuarios] = await Promise.all([
      this.posicoes.listar(),
      this.onibus.listar(),
      this.rotas.listar(),
      this.pessoas.listar(),
      this.usuarios.listar(),
    ]);
    const veiculos = new Map(frota.map((veiculo) => [veiculo.id, veiculo]));
    const nomes = new Map(pessoas.map((pessoa) => [pessoa.id, pessoa.nome]));
    const pessoaDoUsuario = new Map(
      usuarios.filter((conta) => conta.id !== null).map((conta) => [conta.id!, conta.pessoaId]),
    );

    return posicoes.flatMap((posicao) => {
      const veiculo = veiculos.get(posicao.onibusId);
      if (!veiculo) return [];
      const ativas = rotas.filter((rota) => rota.ativo && rota.onibusId === posicao.onibusId);
      const pessoaId = pessoaDoUsuario.get(posicao.usuarioId);
      return [
        {
          onibusId: posicao.onibusId,
          placa: veiculo.placa,
          modelo: veiculo.modelo,
          rota: ativas.length > 0 ? ativas.map((rota) => rota.nome).join(' · ') : null,
          motorista: pessoaId !== undefined ? (nomes.get(pessoaId) ?? null) : null,
          latitude: posicao.latitude,
          longitude: posicao.longitude,
          atualizadoEm: posicao.atualizadoEm.toISOString(),
          desatualizada: posicaoDesatualizada(posicao.atualizadoEm, agora),
        },
      ];
    });
  }

  async porOnibus(onibusId: number, agora = new Date()): Promise<PosicaoDaFrota | null> {
    const lista = await this.executar(agora);
    return lista.find((posicao) => posicao.onibusId === onibusId) ?? null;
  }
}
