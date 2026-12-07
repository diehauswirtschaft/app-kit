<script lang="ts">
  import type { HTMLFormAttributes } from 'svelte/elements';

  interface Props {
    label: string;
    placeholder?: string;
    name?: string;
    value?: string;
    maxlength?: number;
    /** With an action, Enter submits a native GET form. Without one, bind value for live search. */
    action?: string;
    onsubmit?: HTMLFormAttributes['onsubmit'];
  }
  let { label, placeholder = label, name = 'q', value = $bindable(''), maxlength, action, onsubmit }: Props = $props();
  const id = $props.id();
</script>

{#snippet field()}
  <label class="dhw-header-search-label" id={id + '-label'} for={id}>{label}</label>
  <input {id} type="search" {name} placeholder={placeholder || label} bind:value {maxlength}
    autocomplete="off" spellcheck="false" enterkeyhint="search" />
  <button type="button" class="dhw-header-search-clear" aria-label="Suche leeren"><span aria-hidden="true">×</span></button>
  <span class="dhw-header-search-mark" aria-hidden="true"><span class="dhw-header-search-icon"></span></span>
{/snippet}

{#if action}
  <form class="dhw-header-search" role="search" aria-labelledby={id + '-label'} method="get" {action} {onsubmit}>
    {@render field()}
  </form>
{:else}
  <div class="dhw-header-search" role="search" aria-labelledby={id + '-label'}>
    {@render field()}
  </div>
{/if}
