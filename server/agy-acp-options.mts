type AgyChoice = {
  value: string;
  name: string;
  description?: string;
  routeMode?: string;
  options?: never;
};

type AgyChoiceGroup = {
  name: string;
  group?: string;
  options: readonly AgyChoice[];
  value?: never;
};

export interface RawAgyOption {
  id: string;
  name: string;
  category?: string;
  description?: string;
  type: 'select';
  currentValue: string;
  options: readonly (AgyChoice | AgyChoiceGroup)[];
}

type AgyOption = Omit<RawAgyOption, 'options'> & {
  options: readonly (AgyChoice | (AgyChoiceGroup & { group: string }))[];
};

function normalizeOption(option: RawAgyOption): AgyOption {
  const used = new Set(option.options.flatMap(choice => choice?.options && choice.group ? [choice.group] : []));
  return { ...option, options: option.options.map(choice => {
    if (!choice?.options) return choice;
    if (choice.group) return { ...choice, group: choice.group };
    const base = choice.name || 'group';
    let group = base;
    for (let n = 2; used.has(group); n++) group = `${base}-${n}`;
    used.add(group);
    return { ...choice, group };
  }) };
}

export interface AgyDsh {
  model: string;
  models: readonly { id: string; name: string; routeMode?: string }[];
  titleModel?: string;
  effort?: { currentValue: string; options: readonly AgyChoice[] };
  imageMimeTypes: readonly string[];
  setModel(value: string): void | Promise<void>;
  setTitleModel?(value: string): void | Promise<void>;
  setEffort(value: string): void;
}

type AgyCapabilities = { image: boolean; audio: boolean; imageMimeTypes?: readonly string[]; fork?: boolean };

const dshEffort = 'reasoning_effort';
const preferredDshGeminiModel = 'gemini-3.1-pro';

function selectableValues(option: AgyOption | undefined): string[] {
  if (!Array.isArray(option?.options)) return [];
  const choices = option.options as AgyOption['options'];
  return choices.flatMap<AgyChoice | AgyChoiceGroup>(choice => Array.isArray(choice?.options) ? choice.options : [choice])
    .map(choice => choice?.value).filter((value): value is string => typeof value === 'string' && value !== '');
}

export function visibleCapabilities(capabilities: AgyCapabilities, agyDsh: Pick<AgyDsh, 'imageMimeTypes'> | undefined): AgyCapabilities {
  if (!agyDsh) return capabilities;
  const imageMimeTypes = agyDsh.imageMimeTypes;
  return { ...capabilities, image: capabilities.image && imageMimeTypes.length > 0, audio: false,
    imageMimeTypes: capabilities.image ? imageMimeTypes : [] };
}

export function createAgyOptions(agyDsh: AgyDsh | undefined, io: {
  requireOpen(): void;
  getTurn(): { sent: boolean } | undefined;
  setOption(configId: string, value: string): Promise<{ configOptions?: RawAgyOption[] }>;
}) {
  let options: AgyOption[] = [];
  let fullAccess = false;
  let configuration: Promise<unknown> = Promise.resolve();
  const fullAccessChoice = { value: 'full-access', name: 'Full Access',
    description: 'Automatically allow one-time tool requests. Persistent grants require confirmation.' };

  function replace(list: RawAgyOption[]): void {
    options = list.filter(option => Array.isArray(option?.options)).map(normalizeOption);
  }

  function withFullAccess(list: AgyOption[]): AgyOption[] {
    const mode = list.find(option => option.id === 'mode');
    if (!mode || !Array.isArray(mode.options)) return list;
    const modeChoices = mode.options as AgyOption['options'];
    const choices = modeChoices.some(choice => choice?.value === 'full-access')
      ? modeChoices : [...modeChoices, fullAccessChoice];
    return list.map(option => option === mode
      ? { ...option, currentValue: fullAccess ? 'full-access' : option.currentValue, options: choices }
      : option);
  }

  function visibleOptions(): AgyOption[] {
    if (!agyDsh) return withFullAccess(options);
    const effort = agyDsh.effort;
    return withFullAccess([
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: agyDsh.model,
        options: agyDsh.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? { routeMode } : {}) })) },
      ...(agyDsh.setTitleModel ? [{ id: 'dsh_title_model', name: 'Title model', type: 'select' as const,
        currentValue: agyDsh.titleModel ? 'model:' + agyDsh.titleModel : 'session',
        options: [{ value: 'session', name: 'Use conversation model' },
          ...agyDsh.models.map(({ id, name, routeMode }) => ({ value: 'model:' + id, name, ...(routeMode ? { routeMode } : {}) }))] }] : []),
      ...(effort ? [{ id: dshEffort, name: 'Reasoning effort', category: 'thought_level', type: 'select' as const, ...effort }] : []),
      ...options.filter(option => !['model', 'thought_level'].includes(option.category ?? option.id)),
    ]);
  }

  async function selectAvailable(configId: string, preferred?: string): Promise<void> {
    const option = options.find(option => option.id === configId);
    const choices = selectableValues(option);
    const value = [preferred, option?.currentValue].find(value => value !== undefined && choices.includes(value)) ?? choices[0];
    if (configId === 'model' && !value) throw new Error('AGY did not report any available models for this account');
    if (value && value !== option?.currentValue) await configure(configId, value);
  }

  async function selectDshGeminiModel(): Promise<string> {
    // Keep the ACP session on a native Gemini model even after resuming a custom model.
    const option = options.find(option => option.id === 'model');
    const choices = selectableValues(option);
    const value = choices.includes(preferredDshGeminiModel) ? preferredDshGeminiModel
      : choices.find(choice => /^gemini-[a-z0-9][a-z0-9.-]*$/.test(choice));
    if (!value) throw Object.assign(new Error('Antigravity did not report an available Gemini Developer API model'), { status: 409 });
    if (option?.currentValue !== value) await configure('model', value, true);
    return value;
  }

  function currentModelAvailable(dshModel?: string): boolean {
    const model = options.find(option => option.id === 'model');
    const choices = selectableValues(model);
    const currentValue = model?.currentValue;
    return currentValue !== undefined && choices.includes(currentValue) && (!agyDsh || model?.currentValue === dshModel);
  }

  async function configure(configId: string, value: string, internal = false): Promise<AgyOption[]> {
    io.requireOpen();
    const turn = io.getTurn();
    if (turn && (!internal || turn.sent)) throw new Error('Wait for the AGY turn to finish before changing options');
    const updated = configuration.then(async () => {
      io.requireOpen();
      if (configId === 'mode' && value === 'full-access') {
        if (!options.some(option => option.id === 'mode')) throw new Error('AGY did not report a permission mode');
        fullAccess = true;
        return visibleOptions();
      }
      if (configId === 'mode') fullAccess = false;
      if (agyDsh && !internal) {
        if (configId === 'model') {
          await agyDsh.setModel(value);
          return visibleOptions();
        }
        if (configId === 'dsh_title_model') {
          if (!agyDsh.setTitleModel) throw Object.assign(new Error('Selecting a title model is not supported by this connection'), { status: 409 });
          if (value !== 'session' && !value.startsWith('model:')) throw new Error('Invalid title model');
          await agyDsh.setTitleModel(value === 'session' ? '' : value.slice(6));
          return visibleOptions();
        }
        if (configId === dshEffort) {
          agyDsh.setEffort(value);
          return visibleOptions();
        }
        if (configId === 'thought_level') throw new Error('Use the DSH reasoning effort setting');
      }
      if (configId === 'model' || configId === 'thought_level') {
        const option = options.find(option => option.id === configId);
        if (!selectableValues(option).includes(value)) {
          throw Object.assign(new Error(configId === 'model'
            ? 'This AGY model is unavailable for the selected account'
            : 'This AGY thinking level is unavailable for the current model'), { status: 409 });
        }
      }
      const reply = await io.setOption(configId, value);
      if (!Array.isArray(reply?.configOptions)) throw new Error('AGY ACP did not return session options');
      replace(reply.configOptions);
      if (!options.some(option => option.id === configId && option.currentValue === value)) {
        throw new Error(`AGY did not confirm the ${configId} setting`);
      }
      return visibleOptions();
    });
    configuration = updated.catch(() => {});
    return updated;
  }

  return { replace, visibleOptions, get fullAccess() { return fullAccess; },
    wait: (): Promise<unknown> => configuration, configure, selectAvailable, selectDshGeminiModel, currentModelAvailable };
}
