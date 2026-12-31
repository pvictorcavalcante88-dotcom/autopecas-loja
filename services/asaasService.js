const axios = require('axios');

const ASAAS_URL = process.env.ASAAS_URL || 'https://sandbox.asaas.com/api/v3';
const ASAAS_KEY = process.env.ASAAS_API_KEY;

const api = axios.create({
    baseURL: ASAAS_URL,
    headers: { 'access_token': ASAAS_KEY }
});

const limparDigitos = (val) => String(val || '').replace(/\D/g, '');

function extrairErroAsaas(e, prefixo) {
    const listaErros = e.response?.data?.errors;
    const msg = Array.isArray(listaErros) && listaErros.length > 0
        ? listaErros.map((err) => err.description || err.code).join(' | ')
        : e.message;

    const erro = new Error(`${prefixo}: ${msg}`);
    erro.statusCode = e.response?.status || 400;
    return erro;
}

async function criarClienteAsaas(cliente) {
    const cpfLimpo = limparDigitos(cliente.documento);
    const busca = await api.get(`/customers?cpfCnpj=${cpfLimpo}`);
    if (busca.data.data?.length > 0) return busca.data.data[0].id;

    const novo = await api.post('/customers', {
        name: cliente.nome,
        cpfCnpj: cpfLimpo,
        email: cliente.email || undefined,
        mobilePhone: limparDigitos(cliente.telefone) || undefined,
        notificationDisabled: false
    });
    return novo.data.id;
}

async function criarCobrancaPixDireto(cliente, valorTotal, descricao, walletIdAfiliado, comissaoAfiliado) {
    try {
        const clienteId = await criarClienteAsaas(cliente);

        const payload = {
            customer: clienteId,
            billingType: 'PIX',
            value: Number(valorTotal.toFixed(2)),
            dueDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
            description: String(descricao || 'Pedido VUNN').substring(0, 255)
        };

        if (walletIdAfiliado && comissaoAfiliado > 0) {
            payload.split = [{
                walletId: walletIdAfiliado,
                fixedValue: Number(comissaoAfiliado.toFixed(2))
            }];
        }

        const cobranca = await api.post('/payments', payload);
        const paymentId = cobranca.data.id;
        const qrCodeData = await api.get(`/payments/${paymentId}/pixQrCode`);

        return {
            id: paymentId,
            installment: null,
            status: cobranca.data.status,
            payload: qrCodeData.data.payload,
            encodedImage: qrCodeData.data.encodedImage,
            invoiceUrl: cobranca.data.invoiceUrl
        };
    } catch (e) {
        throw extrairErroAsaas(e, 'Erro Asaas PIX');
    }
}

// 🟢 NOVA: Cobrança transparente direto no Cartão (sem redirecionar)
async function criarCobrancaCartaoDireto({
    cliente,
    valorTotal,
    descricao,
    walletIdAfiliado,
    comissaoAfiliado,
    qtdeParcelas = 1,
    creditCard,
    creditCardHolderInfo,
    remoteIp
}) {
    try {
        const clienteId = await criarClienteAsaas(cliente);
        const parcelas = Math.min(12, Math.max(1, parseInt(qtdeParcelas, 10) || 1));
        const valorArredondado = Number(valorTotal.toFixed(2));

        const payload = {
            customer: clienteId,
            billingType: 'CREDIT_CARD',
            dueDate: new Date().toISOString().split('T')[0],
            description: String(descricao || 'Pedido VUNN').substring(0, 255),
            creditCard: {
                holderName: String(creditCard.holderName || '').trim(),
                number: limparDigitos(creditCard.number),
                expiryMonth: String(creditCard.expiryMonth || '').padStart(2, '0'),
                expiryYear: String(creditCard.expiryYear || ''),
                ccv: limparDigitos(creditCard.ccv)
            },
            creditCardHolderInfo: {
                name: String(creditCardHolderInfo.name || cliente.nome || '').trim(),
                email: String(creditCardHolderInfo.email || cliente.email || '').trim(),
                cpfCnpj: limparDigitos(creditCardHolderInfo.cpfCnpj || cliente.documento),
                postalCode: limparDigitos(creditCardHolderInfo.postalCode),
                addressNumber: String(creditCardHolderInfo.addressNumber || 'S/N').trim(),
                phone: limparDigitos(creditCardHolderInfo.phone || cliente.telefone)
            }
        };

        if (remoteIp) {
            payload.remoteIp = remoteIp;
        }

        if (parcelas > 1) {
            payload.installmentCount = parcelas;
            payload.totalValue = valorArredondado;
        } else {
            payload.value = valorArredondado;
        }

        if (walletIdAfiliado && comissaoAfiliado > 0) {
            const comissaoArredondada = Number(comissaoAfiliado.toFixed(2));
            // ⚠️ Valide no Sandbox com um pedido parcelado se sua conta aplica totalFixedValue (total) corretamente
            payload.split = [
                parcelas > 1
                    ? { walletId: walletIdAfiliado, totalFixedValue: comissaoArredondada }
                    : { walletId: walletIdAfiliado, fixedValue: comissaoArredondada }
            ];
        }

        // Nunca logar payload de cartão aqui
        const cobranca = await api.post('/payments', payload);

        return {
            id: cobranca.data.id,
            installment: cobranca.data.installment || null,
            status: cobranca.data.status, // CONFIRMED, PENDING, AWAITING_RISK_ANALYSIS...
            payload: null,
            encodedImage: null,
            invoiceUrl: cobranca.data.invoiceUrl || null
        };
    } catch (e) {
        throw extrairErroAsaas(e, 'Erro ao processar cartão');
    }
}

async function criarLinkPagamento(cliente, valorTotal, descricao, walletIdAfiliado, comissaoAfiliado, qtdeParcelas = 1) {
    try {
        const parcelas = Math.min(12, Math.max(1, parseInt(qtdeParcelas, 10) || 1));
        const isParcelado = parcelas > 1;

        const payload = {
            name: String(descricao || 'Pedido VUNN').substring(0, 255),
            description: String(descricao || 'Pedido VUNN').substring(0, 255),
            value: Number(valorTotal.toFixed(2)),
            dueDateLimitDays: 3,
            notificationDisabled: false,
            billingType: 'CREDIT_CARD',
            chargeType: isParcelado ? 'INSTALLMENT' : 'DETACHED',
            maxInstallmentCount: parcelas
        };

        if (isParcelado) {
            payload.installmentCount = parcelas;
        }

        if (walletIdAfiliado && comissaoAfiliado > 0) {
            payload.split = [{
                walletId: walletIdAfiliado,
                fixedValue: Number(comissaoAfiliado.toFixed(2))
            }];
        }

        const response = await api.post('/paymentLinks', payload);
        return {
            id: response.data.id,
            installment: null,
            status: 'PENDING',
            payload: null,
            encodedImage: null,
            invoiceUrl: response.data.url
        };
    } catch (e) {
        throw extrairErroAsaas(e, 'Erro Asaas Link');
    }
}

module.exports = {
    criarCobrancaPixDireto,
    criarCobrancaCartaoDireto,
    criarLinkPagamento
};