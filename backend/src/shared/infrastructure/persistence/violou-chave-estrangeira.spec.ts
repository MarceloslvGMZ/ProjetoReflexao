import { QueryFailedError } from 'typeorm';
import { violouChaveEstrangeira } from './violou-chave-estrangeira.js';

describe('violouChaveEstrangeira', () => {
  it('reconhece QueryFailedError com código 23503', () => {
    const erro = new QueryFailedError('DELETE FROM rota', [], { code: '23503' });
    expect(violouChaveEstrangeira(erro)).toBe(true);
  });

  it('reconhece erro sem ser instanceof QueryFailedError (cópia ESM)', () => {
    const erro = {
      name: 'QueryFailedError',
      message: 'update or delete on table "rota" violates foreign key constraint',
      code: '23503',
      driverError: { code: '23503' },
    };
    expect(violouChaveEstrangeira(erro)).toBe(true);
  });

  it('reconhece pela mensagem quando o código não vem', () => {
    expect(
      violouChaveEstrangeira(new Error('insert or update violates foreign key constraint "fk"')),
    ).toBe(true);
  });

  it('ignora outros erros de banco', () => {
    const erro = new QueryFailedError('SELECT 1', [], { code: '23505' });
    expect(violouChaveEstrangeira(erro)).toBe(false);
    expect(violouChaveEstrangeira(new Error('boom'))).toBe(false);
    expect(violouChaveEstrangeira(null)).toBe(false);
  });
});
