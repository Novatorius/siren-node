import type { HttpTransport } from '../http';
import type {
  BulkResult,
  CreateProgramParams,
  Program,
  ProgramCurrency,
  ProgramListParams,
  RegistryOptions,
  StatusTypes,
  UpdateProgramParams,
} from '../record-types';
import type { SirenList } from '../types';
import { ProgramBulkAction } from '../taxonomy';
import { bulkRecords, deleteRecord, listRecords, readList, readObject, recordId, writeRecord } from './record-requests';
import { RecordsResource, retrieveRecord } from './records';
import type { RetrieveParams } from './records';

/**
 * Programs (`/programs`): the incentive rules that turn engagements into
 * obligations.
 *
 * Reads retry on a network error, 429 or 5xx, so a caller that runs them
 * from its own durable queue builds the client with `maxRetries: 0`.
 * Every write and delete is sent once. Every id must be a positive whole
 * number, and a bad one throws `SirenError` before sending.
 * A write's answer is lost when it throws `ConnectionError` or a 5xx
 * `ApiError`. Siren may have written before the answer failed, so each
 * write says how to find out before sending it again.
 */
export class ProgramsResource<T = Program> extends RecordsResource<T> {
  /** The filters `GET /programs` reads. {@link list} refuses any other key, `propertyId` included. */
  static readonly LIST_FILTERS = [
    'status',
    'incentiveType',
    'incentiveResolverType',
    'units',
    's',
    'programGroupId',
    'engagementType',
  ] as const;
  /** The id filters its list reads, checked before sending: `programGroupId` takes one id, each a positive whole number. */
  static readonly ID_FILTERS = { one: ['programGroupId'] } as const;

  constructor(http: HttpTransport) {
    super(http, '/programs');
  }

  /**
   * Lists one page of programs with `GET /programs`. Filters: `status`,
   * `incentiveType`, `incentiveResolverType`, `units` (exact match, a list
   * means "any of"), `s` (search name and description) and
   * `programGroupId`. Sort with `orderBy` and `order`.
   * Sends through `listRecords` with {@link LIST_FILTERS} and {@link ID_FILTERS}: any other key
   * and an empty filter list throw `SirenError` before sending, and a 2xx that is not a list throws
   * `UnexpectedResponseError`, never an empty page.
   */
  override list(params: ProgramListParams = {}): Promise<SirenList<T>> {
    return listRecords<T>(this.http, this.path, params, ProgramsResource.LIST_FILTERS, ProgramsResource.ID_FILTERS);
  }

  /**
   * Reads one program with `GET /programs/{id}` through `retrieveRecord`, so it
   * takes `fields`, `include` and `propertyId`. Throws `NotFoundError` for an
   * unknown id.
   */
  retrieve(id: number, params: RetrieveParams = {}): Promise<T> {
    return retrieveRecord<T>(this.http, this.path, id, params);
  }

  /**
   * Creates a program with `POST /programs`, sent once, and answers it.
   * After a lost answer, search
   * with `list({ s })` for the name before sending again, since Siren takes a
   * second create as a new record.
   */
  create(params: CreateProgramParams): Promise<T> {
    return writeRecord<T>(this.http, 'POST', this.path, params);
  }

  /**
   * Updates a program with `PUT /programs/{id}`, sent once. Send only the
   * fields to change. Sending it again after a lost answer sets the same
   * values, so it is safe.
   */
  async update(id: number, params: UpdateProgramParams): Promise<T> {
    const program = recordId(id, 'update');
    return writeRecord<T>(this.http, 'PUT', `${this.path}/${program}`, params);
  }

  /**
   * Deletes a program with `DELETE /programs/{id}`, sent once. The first
   * call marks it `deleted` and answers it, and a second call removes it and
   * answers `null`. After a lost answer, `retrieve` the program before sending
   * again: a second delete of a program the first one marked deleted removes
   * it for good. A program with status `deleted` means the first send
   * worked, and `NotFoundError` means it is gone.
   */
  async delete(id: number): Promise<T | null> {
    const program = recordId(id, 'delete');
    return deleteRecord<T>(this.http, `${this.path}/${program}`);
  }

  /**
   * Runs a bulk action with `POST /programs/bulk`, sent once. Takes 1 to 500
   * ids. A status action sets the same status again, and `permanent_delete`
   * takes only deleted programs and skips ones already gone, so a resend
   * after a lost answer is safe, though `affected` may differ.
   */
  bulk(action: ProgramBulkAction, ids: readonly number[]): Promise<BulkResult> {
    return bulkRecords<BulkResult>(this.http, this.path, action, ids);
  }

  /** The program statuses Siren accepts, `{ options, tones }`, from `GET /programs/status-types`. */
  statusTypes(): Promise<StatusTypes> {
    return readObject<StatusTypes>(this.http, `${this.path}/status-types`);
  }

  /**
   * The incentive resolvers a program can use, `{ options: [{ id, name }] }`,
   * from `GET /programs/incentive-types`.
   */
  incentiveTypes(): Promise<RegistryOptions> {
    return readObject<RegistryOptions>(this.http, `${this.path}/incentive-types`);
  }

  /**
   * The currencies a program can pay in, from `GET /programs/currency-types`,
   * which answers a bare array. Throws `UnexpectedResponseError` when a 2xx
   * body is not a JSON array.
   */
  currencyTypes(): Promise<ProgramCurrency[]> {
    return readList<ProgramCurrency>(this.http, `${this.path}/currency-types`);
  }
}
