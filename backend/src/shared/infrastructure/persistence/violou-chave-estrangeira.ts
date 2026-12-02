/**
 * Postgres sinaliza violação de chave estrangeira com o código 23503.
 * Não usamos `instanceof QueryFailedError`: com ESM o Nest/TypeORM podem
 * carregar duas cópias da classe e o `instanceof` falha — o erro sobe como 500.
 */
export function violouChaveEstrangeira(error: unknown): boolean {
  const codigo = lerCodigoPostgres(error);
  if (codigo === '23503') return true;

  const texto = mensagemDoErro(error).toLowerCase();
  return (
    texto.includes('foreign key') ||
    texto.includes('violates foreign key constraint') ||
    texto.includes('chave estrangeira')
  );
}

function lerCodigoPostgres(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const direto = (error as { code?: unknown }).code;
  if (typeof direto === 'string') return direto;
  const driver = (error as { driverError?: { code?: unknown } }).driverError;
  if (driver && typeof driver.code === 'string') return driver.code;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

function mensagemDoErro(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  if (error instanceof Error) return error.message;
  if ('message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}
