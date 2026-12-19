import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterWebhookDto } from './register-webhook.dto';
import { AddAllowlistEntryDto } from './add-allowlist-entry.dto';

describe('Webhook DTOs (#1545)', () => {
  describe('RegisterWebhookDto', () => {
    it('accepts a valid webhook payload with filterCriteria', async () => {
      const dto = plainToInstance(RegisterWebhookDto, {
        url: 'https://example.com/hook',
        events: ['CreditMinted', 'CreditRetired'],
        filterCriteria: {
          methodologies: ['VCS'],
          min_tonnes: 10,
          event_types: ['CreditMinted'],
        },
      });

      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('rejects an invalid URL', async () => {
      const dto = plainToInstance(RegisterWebhookDto, {
        url: 'not-a-valid-url',
        events: ['CreditMinted'],
      });

      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'url')).toBe(true);
    });

    it('rejects an empty events array', async () => {
      const dto = plainToInstance(RegisterWebhookDto, {
        url: 'https://example.com/hook',
        events: [],
      });

      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'events')).toBe(true);
    });

    it('rejects negative min_tonnes in filterCriteria', async () => {
      const dto = plainToInstance(RegisterWebhookDto, {
        url: 'https://example.com/hook',
        events: ['CreditMinted'],
        filterCriteria: {
          min_tonnes: -5,
        },
      });

      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'filterCriteria')).toBe(true);
    });
  });

  describe('AddAllowlistEntryDto', () => {
    it('accepts valid IPv4, IPv4 CIDR, and IPv6 CIDR', async () => {
      for (const cidr of ['10.0.0.1', '192.168.1.0/24', '2001:db8::/32']) {
        const dto = plainToInstance(AddAllowlistEntryDto, { cidr });
        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      }
    });

    it('rejects invalid CIDR strings and empty values', async () => {
      for (const cidr of ['', 'not-an-ip', '192.168.1.0/99']) {
        const dto = plainToInstance(AddAllowlistEntryDto, { cidr });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
      }
    });
  });
});
