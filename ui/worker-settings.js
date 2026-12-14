// Only use levels advertised by the active model. An instruction in the
// prompt cannot substitute for a confirmed provider setting.
export function requireEffort(values, effort, t) {
  if (!values.includes(effort)) {
    throw Error(t("Intensité indisponible pour ce modèle.") + " " + effort + " · " +
      t("Niveaux disponibles") + " · " + (values.filter(Boolean).join(", ") || t("Par défaut")));
  }
}

export async function configureEffort(configuration, effort, configure, t) {
  const option = configuration.find(({ category, id }) =>
    ["thought_level", "thinking", "effort", "reasoning_effort"].includes(category || id));
  const choices = option?.options?.flatMap(entry => entry.options || [entry]) || [];
  requireEffort(choices.map(entry => entry.value), effort, t);
  if (option.currentValue === effort) return configuration;
  const { configOptions } = await configure({ id: option.id, value: effort });
  if (configOptions?.find(entry => entry.id === option.id)?.currentValue !== effort) {
    throw Error(t("L’agent n’a pas confirmé l’intensité demandée."));
  }
  return configOptions;
}
