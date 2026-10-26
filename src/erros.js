// Erro de regra de negócio com status HTTP; `detalhes` vai para o cliente.
export class ErroNegocio extends Error {
  constructor(status, mensagem, detalhes) {
    super(mensagem);
    this.status = status;
    this.detalhes = detalhes;
  }
}
